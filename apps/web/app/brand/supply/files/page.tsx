'use client';

// Every print file in the drop, flat, on its garment colour, with a
// production-resolution download. The page production works from.

import { useEffect, useState } from 'react';
import { PRINTS, downloadPrint, printUrl, type PrintKey } from '../prints';

const DARK: PrintKey[] = ['hoodie-back', 'hoodie-hood', 'hoodie-sleeve', 'stack-back', 'lattice-back', 'cold-back', 'chest-mark'];

function File({ k }: { k: PrintKey }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { printUrl(k).then(setUrl); }, [k]);
  const p = PRINTS[k];
  const scale = Math.round(3600 / Math.max(p.w, p.h) * 10) / 10 || 3;
  return (
    <figure style={{ margin: 0 }}>
      <div style={{ background: DARK.includes(k) ? '#2a2a2b' : '#ecece8', aspectRatio: '4 / 5', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '8%' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {url && <img src={url} alt={k} style={{ maxWidth: '100%', maxHeight: '100%' }} />}
      </div>
      <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0' }}>
        <span className="mono" style={{ fontSize: 12 }}>{k}.png</span>
        <button className="btn btn-line" onClick={() => downloadPrint(k, scale, `platinum-${k}.png`)}>
          {Math.round(p.w * scale)} × {Math.round(p.h * scale)} ↓
        </button>
      </figcaption>
    </figure>
  );
}

export default function PrintFiles() {
  return (
    <main style={{ maxWidth: 1440, margin: '0 auto', padding: '16px 16px 100px' }}>
      <div className="mono" style={{ textAlign: 'center', fontSize: 11, letterSpacing: '0.14em', color: '#8a8a85', marginBottom: 32 }}>PRINT FILES — DROP 001</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 24 }}>
        {(Object.keys(PRINTS) as PrintKey[]).map((k) => <File key={k} k={k} />)}
      </div>
    </main>
  );
}
