import { useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from 'react';
import { resolvePrivateMedia } from '@/lib/privateMedia';

interface PrivateCoverProps extends ImgHTMLAttributes<HTMLImageElement> {
  thumbnailSize?: number;
  fallback?: ReactNode;
}

export function PrivateCover({ src, thumbnailSize, fallback, onError, onLoad, ...props }: PrivateCoverProps) {
  const slotRef = useRef<HTMLDivElement>(null);
  const [isNearViewport, setIsNearViewport] = useState(false);
  const [resolved, setResolved] = useState<{ src: string; thumbnailSize?: number; url: string }>();
  const [loadedUrl, setLoadedUrl] = useState<string>();
  const [failedUrl, setFailedUrl] = useState<string>();

  useEffect(() => {
    const slot = slotRef.current;
    if (!src || !thumbnailSize || isNearViewport || !slot) return;
    if (typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setIsNearViewport(true);
      observer.disconnect();
    }, { rootMargin: '160px' });
    observer.observe(slot);
    return () => observer.disconnect();
  }, [src, thumbnailSize, isNearViewport]);

  useEffect(() => {
    if (!src || (thumbnailSize && !isNearViewport)) return;
    let active = true;
    setResolved(undefined);
    setLoadedUrl(undefined);
    setFailedUrl(undefined);
    resolvePrivateMedia(src, 'release-covers', thumbnailSize)
      .then(url => { if (active) setResolved({ src, thumbnailSize, url }); })
      .catch(() => { if (active) setResolved(undefined); });
    return () => { active = false; };
  }, [src, thumbnailSize, isNearViewport]);

  const url = resolved?.src === src && resolved?.thumbnailSize === thumbnailSize ? resolved?.url : undefined;
  if (!thumbnailSize) return url ? <img {...props} src={url} onError={onError} onLoad={onLoad} /> : null;

  return (
    <div ref={slotRef} className="relative flex h-full w-full items-center justify-center">
      {(!url || loadedUrl !== url || failedUrl === url) && fallback}
      {url && failedUrl !== url && (
        <img
          {...props}
          className={`absolute inset-0 ${props.className ?? ''} ${loadedUrl === url ? '' : 'opacity-0'}`}
          decoding="async"
          src={url}
          onLoad={event => { setLoadedUrl(url); onLoad?.(event); }}
          onError={event => { setFailedUrl(url); onError?.(event); }}
        />
      )}
    </div>
  );
}
