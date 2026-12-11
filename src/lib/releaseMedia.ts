export const MAX_TRACK_AUDIO_BYTES = 100 * 1024 * 1024;
export const TRACK_PREVIEW_SECONDS = 60;
export const TRACK_CREDIT_NAME_HELP =
  'Gunakan nama asli lengkap sesuai KTP, minimal 2 kata. Hindari nama panggung dan alias untuk mengurangi risiko rilis ditolak oleh DSP seperti Spotify.';

export type TrackPreview = { start: number; end: number };
export type LocalTrackAudio = { file: File; duration: number | null };

export function getTrackPreview(start: number | null | undefined, end: number | null | undefined): TrackPreview | undefined {
  if (start == null || end == null) return undefined;
  return { start, end };
}

export function formatAudioTime(seconds: number): string {
  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  return `${minutes}:${String(wholeSeconds % 60).padStart(2, '0')}`;
}

export function getMinimumReleaseDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find(({ type }) => type === 'year')?.value);
  const month = Number(parts.find(({ type }) => type === 'month')?.value);
  const day = Number(parts.find(({ type }) => type === 'day')?.value);
  return new Date(Date.UTC(year, month - 1, day + 7)).toISOString().slice(0, 10);
}

export function getReleaseDateError(value: string | undefined, existingDate?: string | null): string | undefined {
  if (!value) return 'Tanggal rilis wajib diisi.';
  if (value === existingDate) return;

  const earliest = getMinimumReleaseDate();
  if (value < earliest) {
    return `Tanggal rilis paling awal ${earliest.split('-').reverse().join('/')} (H+7).`;
  }
}
