'use client';

// Every print file in the drop, flat, on its garment colour, with a
// production-resolution download. The page production works from.

import { useEffect, useState } from 'react';
import { PRINTS, downloadPrint, printUrl, type PrintKey } from '../prints';

const LIGHT: PrintKey[] = ['notebook-cover', 'sticker-sheet', 'log-page', 'laptop-stickers'];

function File({ k }: { k: PrintKey }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { printUrl(k).then(setUrl); }, [k]);
  const p = PRINTS[k];
  const scale = Math.round((3600 / Math.max(p.w, p.h)) * 10) / 10 || 3;
  return (
    <figure style={{ margin: 0, borderRight: '1px solid var(--hair)', borderBottom: '1px solid var(--hair)' }}>
      <div style={{ background: LIGHT.includes(k) ? '#e9e9e6' : '#1b1b1f', aspectRatio: '4 / 5', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '8%' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {url && <img src={url} alt={k} style={{ maxWidth: '100%', maxHeight: '100%' }} />}
      </div>
      <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '12px 16px' }}>
        <span className="mono" style={{ fontSize: 12, color: 'var(--paper)' }}>{k}.png</span>
        <button className="btn btn-line" onClick={() => downloadPrint(k, scale, `platinum-${k}.png`)}>
          {Math.round(p.w * scale)} × {Math.round(p.h * scale)} ↓
        </button>
      </figcaption>
    </figure>
  );
}

export default function PrintFiles() {
  return (
    <main>
      <section style={{ padding: '44px 24px 32px', borderBottom: '1px solid var(--hair)' }}>
        <div className="hud">Print files · Drop 002</div>
        <h1 className="h-mono" style={{ fontSize: 'clamp(26px, 3vw, 38px)', margin: '14px 0 0' }}>Production art, flat.</h1>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))', borderLeft: '1px solid var(--hair)' }}>
        {(Object.keys(PRINTS) as PrintKey[]).map((k) => <File key={k} k={k} />)}
      </div>
    </main>
  );
}
