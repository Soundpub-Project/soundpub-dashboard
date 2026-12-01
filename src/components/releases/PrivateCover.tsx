import { useEffect, useState } from 'react';
import { resolvePrivateMedia } from '@/lib/privateMedia';
import type { ImgHTMLAttributes } from 'react';

export function PrivateCover({ src, ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  const [resolved, setResolved] = useState<string>();
  useEffect(() => {
    let active = true;
    setResolved(undefined);
    if (src) resolvePrivateMedia(src, 'release-covers')
      .then(url => { if (active) setResolved(url); })
      .catch(() => { if (active) setResolved(undefined); });
    return () => { active = false; };
  }, [src]);
  return resolved ? <img {...props} src={resolved} /> : null;
}
