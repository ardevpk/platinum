'use client';

// Product mockups for PLATINUM Supply, drawn in SVG: washed cotton from
// two turbulence layers (low-frequency mottling + fine grain), folds as
// blurred strokes, seams as hairlines, and the print files from prints.ts
// laid on as images clipped to the garment.

import { useEffect, useId, useState } from 'react';
import { printUrl, type PrintKey } from './prints';
import type { Product, ViewId } from './products';
import { PtMark } from '../_kit/mark';

function usePrint(key?: PrintKey) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!key) return;
    let on = true;
    printUrl(key).then((u) => on && setUrl(u));
    return () => { on = false; };
  }, [key]);
  return url;
}

type Img = { key: PrintKey; x: number; y: number; w: number; h: number; rotate?: number };

function PrintImage({ img, opacity = 0.94 }: { img: Img; opacity?: number }) {
  const url = usePrint(img.key);
  if (!url) return null;
  const el = <image href={url} x={img.x} y={img.y} width={img.w} height={img.h} preserveAspectRatio="none" opacity={opacity} />;
  return img.rotate ? <g transform={`rotate(${img.rotate} ${img.x + img.w / 2} ${img.y})`}>{el}</g> : el;
}

function Cotton({ id, light }: { id: string; light?: boolean }) {
  return (
    <defs>
      <filter id={`${id}-mott`} x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency="0.009 0.02" numOctaves="3" seed="11" />
        <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  2.2 0 0 0 -1.05" />
      </filter>
      <filter id={`${id}-grain`} x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="1" seed="3" />
        <feColorMatrix values={light ? '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -2.2 1.25' : '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  2.4 0 0 0 -1.1'} />
      </filter>
      <filter id={`${id}-blur`} x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="11" /></filter>
      <filter id={`${id}-drop`} x="-10%" y="-10%" width="120%" height="125%">
        <feDropShadow dx="0" dy="10" stdDeviation="12" floodColor="#000" floodOpacity="0.16" />
      </filter>
      <linearGradient id={`${id}-shade`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#fff" stopOpacity="0.07" />
        <stop offset="0.45" stopColor="#fff" stopOpacity="0" />
        <stop offset="1" stopColor="#000" stopOpacity="0.28" />
      </linearGradient>
      <radialGradient id={`${id}-edge`} cx="0.5" cy="0.42" r="0.62">
        <stop offset="0.6" stopColor="#000" stopOpacity="0" />
        <stop offset="1" stopColor="#000" stopOpacity="0.35" />
      </radialGradient>
    </defs>
  );
}

/** Texture stack for any garment region, drawn inside its clip. */
function Texture({ id, folds, children }: { id: string; folds: string[]; children?: React.ReactNode }) {
  return (
    <>
      <rect width="1000" height="1000" fill={`url(#${id}-shade)`} />
      <rect width="1000" height="1000" filter={`url(#${id}-mott)`} opacity="0.07" />
      {children}
      <rect width="1000" height="1000" filter={`url(#${id}-grain)`} opacity="0.28" />
      <g filter={`url(#${id}-blur)`}>
        {folds.map((d, i) => <path key={i} d={d} stroke={i % 3 === 2 ? '#fff' : '#000'} strokeOpacity={i % 3 === 2 ? 0.05 : 0.22} strokeWidth={i % 3 === 2 ? 18 : 26} fill="none" />)}
      </g>
      <rect width="1000" height="1000" fill={`url(#${id}-edge)`} />
    </>
  );
}

const seam = { fill: 'none', stroke: '#000', strokeOpacity: 0.32, strokeWidth: 1.6 } as const;
const stitch = { fill: 'none', stroke: '#fff', strokeOpacity: 0.09, strokeWidth: 1.2, strokeDasharray: '3 4' } as const;

// ── tee ───────────────────────────────────────────────────────────────────

const TEE_BODY = 'L742 150 C800 168 870 220 940 296 L866 432 L772 388 L782 934 C600 950 400 950 218 934 L228 388 L134 432 L60 296 C130 220 200 168 258 150 Z';
const TEE_BACK = `M392 118 C430 134 570 134 608 118 ${TEE_BODY}`;
const TEE_FRONT = `M392 118 C418 196 582 196 608 118 ${TEE_BODY}`;
const TEE_FOLDS = [
  'M300 560 C322 680 296 800 318 920', 'M706 470 C684 640 716 780 692 930', 'M520 300 C540 420 500 560 530 700',
  'M236 420 C300 446 344 432 392 470', 'M764 420 C700 446 656 432 608 470', 'M420 820 C470 860 560 860 620 820',
];

function Tee({ p, side, vb }: { p: Product; side: 'front' | 'back'; vb?: string }) {
  const id = useId().replace(/:/g, '');
  const sil = side === 'back' ? TEE_BACK : TEE_FRONT;
  const back = p.slug === 'isolation-stack-tee' ? 'stack-back' : p.slug === 'lattice-tee' ? 'lattice-back' : 'cold-back';
  const ratio = back === 'stack-back' ? 1.45 : back === 'lattice-back' ? 1.3 : 1.25;
  const pw = back === 'stack-back' ? 340 : 360;
  return (
    <svg viewBox={vb ?? '0 0 1000 1000'} width="100%" height="100%" role="img" aria-label={`${p.name}, ${side}`}>
      <Cotton id={id} />
      <clipPath id={`${id}-c`}><path d={sil} /></clipPath>
      <path d={sil} fill={p.cotton} filter={`url(#${id}-drop)`} />
      <g clipPath={`url(#${id}-c)`}>
        <Texture id={id} folds={TEE_FOLDS}>
          {side === 'back'
            ? <PrintImage img={{ key: back, x: 500 - pw / 2, y: back === 'stack-back' ? 190 : 215, w: pw, h: pw * ratio }} />
            : <PrintImage img={{ key: 'chest-mark', x: 596, y: 238, w: 64, h: 32 }} />}
        </Texture>
      </g>
      {side === 'front' ? (
        <>
          <path d="M392 118 C418 196 582 196 608 118" {...seam} />
          <path d="M404 120 C430 180 570 180 596 120" {...seam} strokeOpacity={0.5} />
          <path d="M404 120 C430 180 570 180 596 120 L608 118 C582 196 418 196 392 118 Z" fill="#000" opacity="0.18" />
        </>
      ) : (
        <>
          <path d="M392 118 C430 134 570 134 608 118" {...seam} />
          <path d="M396 128 C432 146 568 146 604 128" {...seam} strokeOpacity={0.4} />
        </>
      )}
      <path d="M262 152 C250 232 236 320 228 388" {...seam} />
      <path d="M738 152 C750 232 764 320 772 388" {...seam} />
      <path d="M78 288 L150 422" {...stitch} />
      <path d="M922 288 L850 422" {...stitch} />
      <path d="M222 914 C400 930 600 930 778 914" {...stitch} />
    </svg>
  );
}

// ── hoodie ────────────────────────────────────────────────────────────────

const HOOD_BODY = 'M330 205 C380 190 620 190 670 205 L790 245 C850 268 875 320 888 390 L965 740 C968 760 958 770 940 774 L890 785 C875 788 866 780 862 765 L792 480 L790 905 C600 922 400 922 210 905 L208 480 L138 765 C134 780 125 788 110 785 L60 774 C42 770 32 760 35 740 L112 390 C125 320 150 268 210 245 Z';
const HOOD_BACK = 'M352 238 C326 140 378 46 500 38 C622 46 674 140 648 238 C600 254 400 254 352 238 Z';
const HOOD_FRONT = 'M348 246 C326 150 380 58 500 50 C620 58 674 150 652 246 Z';
const HOOD_OPEN = 'M398 240 C388 162 432 108 500 102 C568 108 612 162 602 240 C560 262 440 262 398 240 Z';
const HOODIE_FOLDS = [
  'M290 520 C312 650 286 780 306 900', 'M716 500 C694 640 722 770 700 900', 'M500 280 C520 420 480 560 512 700',
  'M150 460 C170 560 140 640 120 740', 'M850 460 C830 560 860 640 880 740', 'M420 260 C460 300 540 300 580 260',
];

function Hoodie({ p, side, vb }: { p: Product; side: 'front' | 'back'; vb?: string }) {
  const id = useId().replace(/:/g, '');
  const hood = side === 'back' ? HOOD_BACK : HOOD_FRONT;
  return (
    <svg viewBox={vb ?? '0 0 1000 1000'} width="100%" height="100%" role="img" aria-label={`${p.name}, ${side}`}>
      <Cotton id={id} />
      <clipPath id={`${id}-b`}><path d={HOOD_BODY} /></clipPath>
      <clipPath id={`${id}-h`}><path d={hood} /></clipPath>
      <clipPath id={`${id}-u`}><path d={HOOD_BODY} /><path d={hood} /></clipPath>
      <g filter={`url(#${id}-drop)`}>
        {side === 'front' && <path d={hood} fill={p.cotton} />}
        <path d={HOOD_BODY} fill={p.cotton} />
      </g>
      {side === 'front' && <g clipPath={`url(#${id}-h)`}><Texture id={id} folds={[]} /></g>}
      <g clipPath={`url(#${id}-b)`}>
        <Texture id={id} folds={HOODIE_FOLDS}>
          {side === 'back' && <PrintImage img={{ key: 'hoodie-back', x: 302, y: 290, w: 396, h: 495 }} />}
          {side === 'back' && <PrintImage img={{ key: 'hoodie-sleeve', x: 845, y: 400, w: 50, h: 200, rotate: -9.5 }} />}
          {side === 'front' && <PrintImage img={{ key: 'chest-mark', x: 580, y: 300, w: 64, h: 32 }} />}
        </Texture>
        {/* hem + cuff ribs */}
        <path d="M210 862 C400 880 600 880 790 862 L790 905 C600 922 400 922 210 905 Z" fill="#000" opacity="0.14" />
        <path d="M210 862 C400 880 600 880 790 862" {...seam} />
      </g>
      {side === 'back' ? (
        <>
          <path d={hood} fill={p.cotton} />
          <g clipPath={`url(#${id}-h)`}><Texture id={id} folds={['M430 80 C450 140 440 200 460 240', 'M600 90 C580 150 590 200 570 240']} /></g>
          <g clipPath={`url(#${id}-u)`}><PrintImage img={{ key: 'hoodie-hood', x: 360, y: 40, w: 280, h: 480 }} opacity={0.96} /></g>
          <path d="M500 38 C500 120 500 190 500 248" {...seam} />
          <path d={hood} {...seam} strokeOpacity={0.45} />
        </>
      ) : (
        <>
          <path d={HOOD_OPEN} fill="#121213" />
          <path d={HOOD_OPEN} {...seam} strokeOpacity={0.5} />
          <path d="M466 250 L458 410 M534 250 L542 410" stroke="#d9d9dc" strokeWidth="5" strokeLinecap="square" opacity="0.85" />
          <rect x="452" y="404" width="12" height="22" fill="#a6a6aa" />
          <rect x="536" y="404" width="12" height="22" fill="#a6a6aa" />
          <path d="M350 640 L650 640 L694 830 L306 830 Z" {...seam} />
          <path d="M350 640 L306 760 M650 640 L694 760" {...seam} strokeOpacity={0.5} />
          <path d="M210 862 C400 880 600 880 790 862" {...seam} />
        </>
      )}
      <path d="M45 712 L132 736 M955 712 L868 736" {...seam} />
      <path d="M212 248 C230 320 214 410 208 480 M788 248 C770 320 786 410 792 480" {...seam} />
    </svg>
  );
}

// ── cap ───────────────────────────────────────────────────────────────────

function Cap({ p, view, vb }: { p: Product; view: 'front' | 'side'; vb?: string }) {
  const id = useId().replace(/:/g, '');
  const crown = view === 'front'
    ? 'M255 600 C245 412 370 304 512 300 C655 304 780 412 768 600 C640 578 380 578 255 600 Z'
    : 'M250 600 C250 400 380 285 560 280 C730 284 820 400 812 600 C640 585 420 585 250 600 Z';
  const brim = view === 'front'
    ? 'M236 604 C380 574 640 574 788 604 C800 650 700 712 512 716 C324 712 224 650 236 604 Z'
    : 'M252 600 C200 596 100 612 46 650 C38 666 60 676 110 672 C200 664 280 640 330 616 Z';
  return (
    <svg viewBox={vb ?? '0 0 1000 1000'} width="100%" height="100%" role="img" aria-label={`${p.name}, ${view}`}>
      <Cotton id={id} />
      <filter id={`${id}-thread`}><feDropShadow dx="0" dy="1.6" stdDeviation="0.8" floodColor="#000" floodOpacity="0.85" /></filter>
      <clipPath id={`${id}-c`}><path d={crown} /><path d={brim} /></clipPath>
      <g filter={`url(#${id}-drop)`}>
        <path d={crown} fill={p.cotton} />
        <path d={brim} fill="#171718" />
      </g>
      <g clipPath={`url(#${id}-c)`}>
        <Texture id={id} folds={view === 'front' ? ['M330 420 C360 480 350 540 380 580', 'M700 420 C670 480 680 540 650 580'] : ['M420 380 C450 460 440 540 470 590']} />
      </g>
      {view === 'front' ? (
        <>
          <path d="M512 304 C470 380 430 480 410 584 M512 304 C556 380 596 480 616 584" {...seam} />
          <path d="M250 602 C380 576 640 576 774 602" {...seam} strokeOpacity={0.5} />
          <path d="M262 626 C400 600 620 600 762 626" {...stitch} />
          <path d="M290 660 C420 640 600 640 734 660" {...stitch} />
          <ellipse cx="512" cy="302" rx="16" ry="6" fill={p.cotton} stroke="#000" strokeOpacity="0.4" />
          <circle cx="350" cy="392" r="5" fill="#0d0d0e" /><circle cx="674" cy="392" r="5" fill="#0d0d0e" />
          <path id={`${id}-arc`} d="M330 506 Q512 474 694 506" fill="none" />
          <text filter={`url(#${id}-thread)`} style={{ fontFamily: 'var(--font-michroma), sans-serif', fontSize: 40, letterSpacing: '0.16em', fill: '#d4d4d8' }}>
            <textPath href={`#${id}-arc`} startOffset="50%" textAnchor="middle">PLATINUM</textPath>
          </text>
        </>
      ) : (
        <>
          <path d="M560 284 C520 380 500 480 498 590 M560 284 C640 380 700 470 730 594" {...seam} />
          <path d="M260 604 C420 590 640 590 806 604" {...seam} strokeOpacity={0.5} />
          <path d="M240 606 C190 610 120 626 76 652" {...stitch} />
          <ellipse cx="560" cy="282" rx="15" ry="6" fill={p.cotton} stroke="#000" strokeOpacity="0.4" />
          <circle cx="680" cy="400" r="5" fill="#0d0d0e" />
          <g filter={`url(#${id}-thread)`} transform="translate(580 430)" style={{ color: '#d4d4d8' }}>
            <PtMark size={64} />
          </g>
          <path d="M800 560 L812 600 L790 604 Z" fill="#a08348" opacity="0.9" />
        </>
      )}
    </svg>
  );
}

// ── notebook ──────────────────────────────────────────────────────────────

function Notebook({ p, view, vb }: { p: Product; view: 'front' | 'spread'; vb?: string }) {
  const id = useId().replace(/:/g, '');
  const cover = usePrint('notebook-cover');
  if (view === 'spread') {
    return (
      <svg viewBox={vb ?? '0 0 1000 1000'} width="100%" height="100%" role="img" aria-label={`${p.name}, inside`}>
        <Cotton id={id} light />
        <pattern id={`${id}-dots`} width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="8" cy="8" r="1.3" fill="#b9b9b4" /></pattern>
        <linearGradient id={`${id}-gut`} x1="0" x2="1">
          <stop offset="0.42" stopColor="#000" stopOpacity="0" /><stop offset="0.5" stopColor="#000" stopOpacity="0.16" /><stop offset="0.58" stopColor="#000" stopOpacity="0" />
        </linearGradient>
        <g filter={`url(#${id}-drop)`}><rect x="110" y="240" width="780" height="540" fill="#f6f6f2" /></g>
        <rect x="126" y="256" width="358" height="508" fill={`url(#${id}-dots)`} />
        <rect x="516" y="256" width="358" height="508" fill={`url(#${id}-dots)`} />
        <rect x="110" y="240" width="780" height="540" fill={`url(#${id}-gut)`} />
        <g stroke="#1b1b1b" strokeWidth="1.6" fill="none">
          <path d="M640 380 L716 336 L792 380 L716 424 Z M640 380 L640 480 L716 524 L792 480 L792 380 M716 424 L716 524" />
          <path d="M640 480 L716 436 L792 480 M716 336 L716 436" strokeDasharray="4 5" opacity="0.5" />
        </g>
        {[[640, 380], [716, 336], [792, 380], [716, 424], [640, 480], [716, 524], [792, 480], [678, 452], [754, 452], [716, 380]].map(([x, y], i) => (
          <rect key={i} x={x - 4} y={y - 4} width="8" height="8" fill="#1b1b1b" />
        ))}
        <text x="640" y="580" style={{ fontFamily: 'var(--font-instrument), serif', fontStyle: 'italic', fontSize: 22, fill: '#1b1b1b' }}>fig. 1 — the cell, before the fleet</text>
        <text x="150" y="300" style={{ fontFamily: 'var(--font-jetbrains), monospace', fontSize: 13, fill: '#55554f', letterSpacing: '0.08em' }}>NO. ______  DATE ______</text>
      </svg>
    );
  }
  return (
    <svg viewBox={vb ?? '0 0 1000 1000'} width="100%" height="100%" role="img" aria-label={`${p.name}, cover`}>
      <Cotton id={id} light />
      <g filter={`url(#${id}-drop)`}><rect x="290" y="128" width="420" height="588" fill="#fafaf8" /></g>
      {cover && <image href={cover} x="290" y="128" width="420" height="588" preserveAspectRatio="none" />}
      <rect x="290" y="128" width="420" height="588" filter={`url(#${id}-grain)`} opacity="0.12" />
      <rect x="290" y="128" width="10" height="588" fill="#000" opacity="0.06" />
      <rect x="664" y="128" width="12" height="588" fill="#141414" />
      <rect x="664" y="128" width="12" height="588" fill="url(#none)" />
      <rect x="290" y="716" width="420" height="6" fill="#e9e9e4" />
    </svg>
  );
}

// ── stickers ──────────────────────────────────────────────────────────────

function Stickers({ p, vb }: { p: Product; vb?: string }) {
  const id = useId().replace(/:/g, '');
  const sheet = usePrint('sticker-sheet');
  return (
    <svg viewBox={vb ?? '0 0 1000 1000'} width="100%" height="100%" role="img" aria-label={p.name}>
      <Cotton id={id} light />
      <g filter={`url(#${id}-drop)`}><rect x="230" y="90" width="540" height="720" fill="#f7f7f5" /></g>
      {sheet && <image href={sheet} x="230" y="90" width="540" height="720" preserveAspectRatio="none" />}
    </svg>
  );
}

// ── flat artwork ──────────────────────────────────────────────────────────

const ARTWORK: Partial<Record<string, PrintKey[]>> = {
  'specimen-78-hoodie': ['hoodie-back', 'hoodie-hood', 'hoodie-sleeve'],
  'isolation-stack-tee': ['stack-back'],
  'lattice-tee': ['lattice-back'],
  'cold-start-tee': ['cold-back'],
  'unit-cell-notebook': ['notebook-cover'],
};

function Artwork({ p }: { p: Product }) {
  const keys = ARTWORK[p.slug] ?? [];
  const dark = p.kind !== 'notebook';
  return (
    <div style={{ position: 'absolute', inset: 0, background: dark ? p.cotton : '#ecece8', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4%', padding: '7%' }}>
      {keys.map((k, i) => <ArtImg key={k} k={k} grow={i === 0 ? 3 : 1} />)}
      {(['tl', 'tr', 'bl', 'br'] as const).map((c) => <span key={c} className={`corner-tick ${c}`} style={{ borderColor: dark ? '#6e6e76' : '#9a9a94' }} />)}
    </div>
  );
}

function ArtImg({ k, grow }: { k: PrintKey; grow: number }) {
  const url = usePrint(k);
  return (
    <div style={{ flex: grow, height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: 0 }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {url && <img src={url} alt="" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />}
    </div>
  );
}

// ── dispatcher ────────────────────────────────────────────────────────────

const DETAIL: Record<string, string> = {
  'specimen-78-hoodie': '330 30 340 300',
  'isolation-stack-tee': '330 180 340 300',
  'lattice-tee': '320 200 360 320',
  'cold-start-tee': '320 380 360 300',
  cap: '300 400 424 150',
  'plate-stickers': '230 90 300 300',
};

export function ProductImage({ p, view }: { p: Product; view: ViewId }) {
  const vb = view === 'detail' ? DETAIL[p.slug] : undefined;
  const side = view === 'front' ? 'front' : 'back';
  let el: React.ReactNode;
  if (view === 'print') el = <Artwork p={p} />;
  else if (p.kind === 'tee') el = <Tee p={p} side={side} vb={vb} />;
  else if (p.kind === 'hoodie') el = <Hoodie p={p} side={side} vb={vb} />;
  else if (p.kind === 'cap') el = <Cap p={p} view={view === 'side' ? 'side' : 'front'} vb={vb} />;
  else if (p.kind === 'notebook') el = <Notebook p={p} view={view === 'spread' ? 'spread' : 'front'} />;
  else el = <Stickers p={p} vb={vb} />;
  return <div style={{ position: 'absolute', inset: 0 }}>{el}</div>;
}
