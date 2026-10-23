'use client';

// Temporary review page for drop 003: every product's views, rendered the way
// the store renders them. Remove once DROP_003 is wired into the store.

import { useEffect, useState } from 'react';
import { DROP_003 } from '../drop-003-products';
import { composeMockup } from '../mockup-engine';
import { printCanvas } from '../prints';
import { frameFlat, framePhoto, isStudioBlank } from '../frame';
import type { Product, View } from '../products';

function Shot({ p, v }: { p: Product; v: View }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const key = `d3:${p.slug}:${v.id}`;
    let job: Promise<string | null>;
    if ('photo' in v) {
      job = composeMockup(key, v.photo).then((u) => (isStudioBlank(v.photo.src) ? framePhoto(key, u, v.photo.src) : u));
    } else if ('flat' in v) {
      job = printCanvas(v.flat, 2).then((c) => (v.bg === '#e4e4e1' ? frameFlat(key, c) : c.toDataURL('image/png')));
    } else {
      const of = p.views.find((x) => x.id === v.detail.of);
      job = of && 'photo' in of ? composeMockup(`d3:${p.slug}:${of.id}`, of.photo) : of && 'flat' in of ? printCanvas(of.flat, 2).then((c) => c.toDataURL()) : Promise.resolve(null);
    }
    job.then((u) => { if (live) setUrl(u); }).catch((e) => console.error('[d3]', p.slug, v.id, e));
    return () => { live = false; };
  }, [p, v]);
  const d = 'detail' in v ? v.detail : null;
  const bg = 'flat' in v && v.bg !== '#e4e4e1' ? v.bg : '#e0e0dd';
  return (
    <figure style={{ margin: 0 }}>
      <div style={{ position: 'relative', aspectRatio: '1', overflow: 'hidden', background: bg }}>
        {url && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={url} alt={`${p.name}, ${v.label}`} style={{
            width: '100%', height: '100%', objectFit: 'flat' in v && v.bg !== '#e4e4e1' ? 'contain' : 'cover', display: 'block',
            transformOrigin: d ? `${d.cx * 100}% ${d.cy * 100}%` : undefined,
            transform: d ? `translate(${(0.5 - d.cx) * 100}%, ${(0.5 - d.cy) * 100}%) scale(${d.zoom})` : undefined,
          }} />
        )}
      </div>
      <figcaption style={{ font: '400 11px var(--mono)', color: 'var(--dim)', padding: '6px 0' }}>{v.label}</figcaption>
    </figure>
  );
}

export default function Drop003Preview() {
  return (
    <main style={{ padding: '32px clamp(16px, 4vw, 48px)', display: 'grid', gap: 48 }}>
      {DROP_003.map((p) => (
        <section key={p.slug} id={p.slug}>
          <h2 style={{ font: '400 22px var(--display)', color: 'var(--paper)', margin: '0 0 4px' }}>{p.name} · {p.colorway}</h2>
          <p style={{ font: '400 12px var(--mono)', color: 'var(--dim)', margin: '0 0 12px' }}>{p.blurb}</p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))', gap: 12 }}>
            {p.views.map((v) => <Shot key={v.id} p={p} v={v} />)}
          </div>
        </section>
      ))}
    </main>
  );
}
