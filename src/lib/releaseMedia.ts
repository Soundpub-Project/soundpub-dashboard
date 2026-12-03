export const MAX_TRACK_AUDIO_BYTES = 100 * 1024 * 1024;
export const TRACK_PREVIEW_SECONDS = 60;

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
