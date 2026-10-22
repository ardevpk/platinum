'use client';

// One product view as an image: a composed photo mockup, a zoomed detail of
// another view, or the flat print on its ground. Everything is rendered in
// the browser once and cached by product + view.

import { useEffect, useState } from 'react';
import { composeMockup } from './mockup-engine';
import { printCanvas } from './prints';
import { STUDIO, STUDIO_BG, bySlug, type Product, type View } from './products';

function useViewUrl(p: Product, v: View | undefined) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!v) return;
    const of = 'detail' in v ? p.views.find((x) => x.id === v.detail.of) : v;
    if (!of) return;
    const job = 'photo' in of
      ? composeMockup(`${p.slug}:${of.id}`, of.photo)
      : 'flat' in of
        ? printCanvas(of.flat, 2).then((c) => c.toDataURL('image/png'))
        : Promise.resolve(null);
    job.then((u) => { if (live) setUrl(u); }).catch((e) => console.error('[supply] view render failed', p.slug, e));
    return () => { live = false; };
  }, [p, v]);
  return url;
}

/** Takes a slug, not a product: products carry functions, which can't cross
 *  from a server component into this client one. */
export function ProductImage({ slug, viewId, priority }: { slug: string; viewId: string; priority?: boolean }) {
  const p = bySlug(slug)!;
  const v = p.views.find((x) => x.id === viewId) ?? p.views[0];
  const url = useViewUrl(p, v);
  const box: React.CSSProperties = { position: 'absolute', inset: 0, overflow: 'hidden' };
  // the ground a view sits on: the studio sweep for photos and studio flats
  // (all photo blanks are studio shots), dark for print files
  const flatOf = 'detail' in v ? p.views.find((x) => x.id === v.detail.of) : v;
  const ground = flatOf && 'flat' in flatOf && flatOf.bg !== STUDIO ? flatOf.bg : STUDIO_BG;
  if (!url) return <div style={{ ...box, background: ground }} className="pv-loading" aria-hidden />;

  if ('flat' in v) {
    const studio = v.bg === STUDIO;
    return (
      <div style={{ ...box, background: studio ? STUDIO_BG : v.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: studio ? '11%' : '9%' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt={`${p.name}, ${v.label}`} style={{ maxWidth: '100%', maxHeight: '100%', filter: studio ? 'drop-shadow(0 18px 22px rgba(0,0,0,.28)) drop-shadow(0 2px 3px rgba(0,0,0,.18))' : undefined }} loading={priority ? 'eager' : 'lazy'} />
      </div>
    );
  }
  const d = 'detail' in v ? v.detail : null;
  return (
    <div style={{ ...box, background: ground }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={url}
        alt={`${p.name}, ${v.label}`}
        loading={priority ? 'eager' : 'lazy'}
        style={{
          width: '100%', height: '100%', objectFit: 'cover', display: 'block',
          // scale about the detail point, then slide that point to the centre
          transformOrigin: d ? `${d.cx * 100}% ${d.cy * 100}%` : undefined,
          transform: d ? `translate(${(0.5 - d.cx) * 100}%, ${(0.5 - d.cy) * 100}%) scale(${d.zoom})` : undefined,
        }}
      />
    </div>
  );
}
