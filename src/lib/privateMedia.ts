import { supabase } from '@/integrations/supabase/client';

export type PrivateBucket = 'release-covers' | 'track-audio';
const allowedHosts = new Set(['supabase.carubra.com', 'opkvvdgnhhopkkeaokzo.supabase.co']);
const cache = new Map<string, { url: string; until: number }>();
const pendingRequests = new Map<string, Promise<string>>();

export function privateMediaPath(ref: string | null | undefined, bucket: PrivateBucket): string | null {
  if (!ref) return null;
  try {
    const url = new URL(ref);
    const current = new URL(import.meta.env.VITE_SUPABASE_URL);
    if (url.origin !== current.origin && !allowedHosts.has(url.hostname)) return null;
    const match = url.pathname.match(/^\/storage\/v1\/object\/(?:sign|public|authenticated)\/([^/]+)\/(.+)$/);
    if (!match || match[1] !== bucket) return null;
    return match[2].split('/').map(decodeURIComponent).join('/');
  } catch {
    return ref.startsWith(`${bucket}/`) ? ref.slice(bucket.length + 1) : null;
  }
}

export function stablePrivateMediaRef(path: string, bucket: PrivateBucket): string {
  return supabase.storage.from(bucket).getPublicUrl(path).data.publicUrl;
}

export async function resolvePrivateMedia(ref: string, bucket: PrivateBucket, thumbnailSize?: number): Promise<string> {
  const path = privateMediaPath(ref, bucket);
  const transform = bucket === 'release-covers' && thumbnailSize
    ? { width: thumbnailSize, height: thumbnailSize, resize: 'cover' as const, quality: 70 }
    : undefined;
  if (!path) {
    if (transform) throw new Error('Thumbnail tidak tersedia');
    return ref;
  }
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user.id) throw new Error('Sesi untuk membaca media tidak tersedia');
  const key = JSON.stringify([session.user.id, bucket, path, transform ?? 'original']);
  const cached = cache.get(key);
  if (cached && cached.until > Date.now()) return cached.url;
  const pending = pendingRequests.get(key);
  if (pending) return pending;

  const request = supabase.storage.from(bucket).createSignedUrl(path, 900, transform ? { transform } : undefined)
    .then(({ data, error }) => {
      if (error || !data?.signedUrl) throw error || new Error('Media tidak tersedia');
      cache.set(key, { url: data.signedUrl, until: Date.now() + 12 * 60 * 1000 });
      return data.signedUrl;
    })
    .finally(() => pendingRequests.delete(key));
  pendingRequests.set(key, request);
  return request;
}
