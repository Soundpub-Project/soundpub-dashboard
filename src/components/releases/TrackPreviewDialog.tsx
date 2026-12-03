import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Loader2, Pause, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { resolvePrivateMedia } from '@/lib/privateMedia';
import { readLocalWaveform, readRemoteWaveform } from '@/lib/audioWaveform';
import { formatAudioTime, TRACK_PREVIEW_SECONDS, type TrackPreview } from '@/lib/releaseMedia';

interface TrackPreviewDialogProps {
  audioUrl?: string;
  localAudio?: File;
  duration: number;
  initialStart: number;
  onClose: () => void;
  onSave: (range: TrackPreview) => void;
}

export function TrackPreviewDialog({ audioUrl, localAudio, duration, initialStart, onClose, onSave }: TrackPreviewDialogProps) {
  const maxStart = Math.max(0, Math.floor(duration) - TRACK_PREVIEW_SECONDS);
  const [start, setStart] = useState(Math.min(initialStart, maxStart));
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [peaks, setPeaks] = useState<Float32Array>();
  const [waveformLoading, setWaveformLoading] = useState(false);
  const [waveformError, setWaveformError] = useState('');
  const [waveformAttempt, setWaveformAttempt] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const blobUrl = useRef<string>();
  const playbackRequest = useRef(0);
  const dragOffset = useRef(0);
  const end = start + TRACK_PREVIEW_SECONDS;
  const remoteWaveformUrl = waveformAttempt > 0 && !localAudio ? audioUrl : undefined;

  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      playbackRequest.current += 1;
      audio?.pause();
      if (blobUrl.current) URL.revokeObjectURL(blobUrl.current);
    };
  }, []);

  useEffect(() => {
    if (!localAudio && !remoteWaveformUrl) return;
    const controller = new AbortController();
    setWaveformLoading(true);
    setWaveformError('');
    const load = async () => {
      try {
        let waveform: Float32Array;
        if (localAudio) {
          waveform = await readLocalWaveform(localAudio);
        } else if (remoteWaveformUrl) {
          const source = await resolvePrivateMedia(remoteWaveformUrl, 'track-audio');
          if (controller.signal.aborted) return;
          waveform = await readRemoteWaveform(source, controller.signal);
        } else {
          return;
        }
        if (!controller.signal.aborted) setPeaks(waveform);
      } catch (error) {
        if (!controller.signal.aborted) {
          setWaveformError(error instanceof Error && error.message === 'Waveform tersedia untuk audio maksimal 100 MB.'
            ? error.message
            : 'Waveform tidak dapat dibaca di browser ini.');
        }
      } finally {
        if (!controller.signal.aborted) setWaveformLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [localAudio, remoteWaveformUrl, waveformAttempt]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context || !peaks) return;
    const { width, height } = canvas;
    const styles = getComputedStyle(canvas);
    const accent = styles.getPropertyValue('--primary').trim();
    const muted = styles.getPropertyValue('--muted-foreground').trim();
    const barWidth = width / peaks.length;
    context.clearRect(0, 0, width, height);
    peaks.forEach((peak, index) => {
      const time = ((index + 0.5) / peaks.length) * duration;
      const barHeight = Math.max(1.5, Math.min(1, peak) * height * 0.88);
      context.fillStyle = time >= start && time < end ? `hsl(${accent})` : `hsl(${muted} / 0.52)`;
      context.fillRect(index * barWidth, (height - barHeight) / 2, Math.max(1, barWidth - 0.4), barHeight);
    });
  }, [duration, start, end, peaks]);

  function pausePreview() {
    playbackRequest.current += 1;
    audioRef.current?.pause();
    setPlaying(false);
    setLoading(false);
  }

  function moveStart(value: number) {
    pausePreview();
    setStart(Math.max(0, Math.min(Math.round(value), maxStart)));
  }

  function pointerTime(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return ((event.clientX - rect.left) / rect.width) * duration;
  }

  function beginDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || maxStart === 0) return;
    const time = pointerTime(event);
    dragOffset.current = time >= start && time <= end ? time - start : 0;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    moveStart(time - dragOffset.current);
  }

  function onTimelineKey(event: KeyboardEvent<HTMLDivElement>) {
    const positions: Record<string, number> = {
      ArrowRight: start + 1, ArrowUp: start + 1,
      ArrowLeft: start - 1, ArrowDown: start - 1,
      PageUp: start + 10, PageDown: start - 10,
      Home: 0, End: maxStart,
    };
    if (!(event.key in positions)) return;
    event.preventDefault();
    event.stopPropagation();
    moveStart(positions[event.key]);
  }

  async function playPreview() {
    if (playing) {
      pausePreview();
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
    const request = ++playbackRequest.current;
    setError('');
    setLoading(true);
    try {
      if (!audio.getAttribute('src')) {
        if (localAudio) blobUrl.current = URL.createObjectURL(localAudio);
        const source = blobUrl.current ?? (audioUrl && await resolvePrivateMedia(audioUrl, 'track-audio'));
        if (request !== playbackRequest.current) return;
        if (!source) throw new Error('Audio tidak tersedia');
        audio.src = source;
      }
      audio.currentTime = start;
      await audio.play();
      if (request === playbackRequest.current) setPlaying(true);
    } catch {
      if (request === playbackRequest.current) {
        setError('Audio tidak dapat diputar di browser ini. Rentang waktu tetap bisa disimpan.');
      }
    } finally {
      if (request === playbackRequest.current) setLoading(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Rentang preview audio</DialogTitle>
          <DialogDescription>
            Geser blok 60 detik atau klik timeline untuk menentukan titik mulai.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div
            role="slider"
            tabIndex={0}
            aria-label="Titik mulai preview dalam detik"
            aria-valuemin={0}
            aria-valuemax={maxStart}
            aria-valuenow={start}
            aria-valuetext={`${formatAudioTime(start)} sampai ${formatAudioTime(end)}`}
            className="relative h-24 touch-none select-none overflow-hidden rounded-lg border bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-32"
            onKeyDown={onTimelineKey}
            onPointerDown={beginDrag}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) moveStart(pointerTime(event) - dragOffset.current);
            }}
          >
            <div
              className="absolute inset-y-0 min-w-px cursor-grab border-x-2 border-primary bg-primary/15 active:cursor-grabbing"
              style={{ left: `${(start / duration) * 100}%`, width: `${(TRACK_PREVIEW_SECONDS / duration) * 100}%` }}
            />
            {peaks ? (
              <canvas ref={canvasRef} width={960} height={256} aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" />
            ) : (
              <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-border" />
            )}
          </div>
          <div className="flex justify-between gap-2 text-xs tabular-nums text-muted-foreground">
            <span>0:00</span>
            <span>{formatAudioTime(duration)}</span>
          </div>
          <p className="text-sm tabular-nums">
            <strong>{formatAudioTime(start)} – {formatAudioTime(end)}</strong>
            <span className="ml-2 text-muted-foreground">60 detik</span>
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" size="sm" onClick={playPreview} disabled={loading}>
              {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> :
                playing ? <Pause className="mr-2 h-4 w-4" /> : <Play className="mr-2 h-4 w-4" />}
              {playing ? 'Jeda preview' : 'Putar preview'}
            </Button>
            {!localAudio && !peaks && !waveformLoading && (
              <Button type="button" variant="ghost" size="sm" onClick={() => setWaveformAttempt((attempt) => attempt + 1)}>
                Muat waveform
              </Button>
            )}
            {waveformLoading && <span role="status" className="text-xs text-muted-foreground">Membaca waveform…</span>}
            {waveformError && <span role="status" className="text-xs text-muted-foreground">{waveformError}</span>}
            {error && <p role="status" className="text-xs text-muted-foreground">{error}</p>}
          </div>
          <audio
            ref={audioRef}
            preload="none"
            onTimeUpdate={(event) => { if (event.currentTarget.currentTime >= end && !event.currentTarget.paused) pausePreview(); }}
            onEnded={pausePreview}
          />
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Batal</Button>
          <Button type="button" onClick={() => onSave({ start, end })}>Simpan rentang</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
