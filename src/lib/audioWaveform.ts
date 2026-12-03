import { MAX_TRACK_AUDIO_BYTES } from '@/lib/releaseMedia';

const BAR_COUNT = 480;
const localWaveforms = new WeakMap<File, Promise<Float32Array>>();

async function readWaveform(bytes: ArrayBuffer): Promise<Float32Array> {
  // A low sample rate is sufficient for the timeline and keeps the decoded buffer small.
  const context = new OfflineAudioContext(1, 1, 12000);
  const audio = await context.decodeAudioData(bytes);
  const peaks = new Float32Array(BAR_COUNT);
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const samples = audio.getChannelData(channel);
    for (let bar = 0; bar < BAR_COUNT; bar++) {
      const start = Math.floor((bar / BAR_COUNT) * samples.length);
      const end = Math.floor(((bar + 1) / BAR_COUNT) * samples.length);
      let peak = peaks[bar];
      for (let i = start; i < end; i++) {
        peak = Math.max(peak, Math.abs(samples[i]));
      }
      peaks[bar] = peak;
    }
  }
  return peaks;
}

export function readLocalWaveform(file: File): Promise<Float32Array> {
  let waveform = localWaveforms.get(file);
  if (!waveform) {
    waveform = file.arrayBuffer().then(readWaveform);
    localWaveforms.set(file, waveform);
  }
  return waveform;
}

export async function readRemoteWaveform(url: string, signal: AbortSignal): Promise<Float32Array> {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error('Waveform gagal dimuat.');

  const sizeError = 'Waveform tersedia untuk audio maksimal 100 MB.';
  if (Number(response.headers.get('Content-Length')) > MAX_TRACK_AUDIO_BYTES) {
    await response.body.cancel();
    throw new Error(sizeError);
  }

  const reader = response.body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_TRACK_AUDIO_BYTES) {
        await reader.cancel();
        throw new Error(sizeError);
      }
      chunks.push(value);
    }

    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks.length = 0;
    return await readWaveform(bytes.buffer);
  } finally {
    reader.releaseLock();
  }
}
