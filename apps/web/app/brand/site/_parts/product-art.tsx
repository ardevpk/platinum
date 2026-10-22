'use client';

// The product banners' visuals, one per product, each explaining the product
// rather than decorating it. Canvas 2D at devicePixelRatio (≤ 2), sized to the
// element on every resize, animated only on screen and frozen to a still
// frame under prefers-reduced-motion. Edges fade out through a CSS mask on
// the wrapper (.pa), so nothing ends in a hard panel cut.
//   volumes    one volume feeding a field of sandboxes: paths fan out, commit
//              pulses travel back, a few cells light cobalt as they commit
//   sandboxes  a field of cells cold-starting in calm waves
//   inference  token streams: columns of tokens flowing out, phosphor heads

import { useEffect, useRef } from 'react';

type Kind = 'volumes' | 'sandboxes' | 'inference';
type Draw = (c: CanvasRenderingContext2D, w: number, h: number, t: number, light: string) => void;

const INK = '#0a0a0c', LINE = '232,232,236';

function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function hash(i: number) { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; }

// ── volumes: one volume, many sandboxes ────────────────────────────────────
const volumes: Draw = (c, w, h, t, light) => {
  c.fillStyle = INK; c.fillRect(0, 0, w, h);
  const vx = w * 0.46, vy = h / 2, vs = Math.min(60, h * 0.19);
  // the field of sandboxes, right of the volume
  const cell = Math.max(8, Math.round(h / 28)), gap = Math.round(cell * 0.75), p = cell + gap;
  const x0 = w * 0.62, cols = Math.max(4, Math.floor((w * 0.36) / p)), rows = Math.max(4, Math.floor((h * 0.8) / p));
  const y0 = (h - rows * p + gap) / 2;
  const cells: { x: number; y: number; i: number }[] = [];
  for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) cells.push({ x: x0 + k * p, y: y0 + r * p, i: r * cols + k });
  // paths: a fan from the volume's right edge to the first column of each row
  c.lineWidth = 1;
  for (let r = 0; r < rows; r++) {
    const ty = y0 + r * p + cell / 2;
    c.strokeStyle = `rgba(${LINE},${0.08 + 0.04 * Math.sin(r)})`;
    c.beginPath(); c.moveTo(vx + vs / 2, vy);
    c.bezierCurveTo(vx + vs / 2 + (x0 - vx) * 0.45, vy, x0 - (x0 - vx) * 0.35, ty, x0 - 4, ty); c.stroke();
    // a pulse along this path: down (pull) or back (commit)
    const ph = (t * 0.22 + hash(r) * 5) % 1, back = hash(r + 99) < 0.35;
    const u = back ? 1 - ph : ph;
    const bx = (s: number) => { const a = vx + vs / 2, b = vx + vs / 2 + (x0 - vx) * 0.45, d = x0 - (x0 - vx) * 0.35, e = x0 - 4; const m = 1 - s; return m * m * m * a + 3 * m * m * s * b + 3 * m * s * s * d + s * s * s * e; };
    const by = (s: number) => { const m = 1 - s; return m * m * m * vy + 3 * m * m * s * vy + 3 * m * s * s * ty + s * s * s * ty; };
    c.fillStyle = back ? light : `rgba(${LINE},.7)`;
    c.fillRect(bx(u) - 1.5, by(u) - 1.5, 3, 3);
  }
  // the cells: hairline boxes; some running (filled dim), a few committing (lit)
  for (const s of cells) {
    const run = hash(s.i * 7 + 3) < 0.4;
    const commit = ((t * 0.6 + hash(s.i) * 9) % 4) < 0.5 && hash(s.i + 5) < 0.3;
    if (commit) { c.fillStyle = light; c.fillRect(s.x, s.y, cell, cell); }
    else if (run) { c.fillStyle = `rgba(${LINE},.18)`; c.fillRect(s.x, s.y, cell, cell); }
    else { c.strokeStyle = `rgba(${LINE},.16)`; c.strokeRect(s.x + 0.5, s.y + 0.5, cell - 1, cell - 1); }
  }
  // the volume: a stacked block with its commit head readout
  c.fillStyle = INK; c.fillRect(vx - vs / 2, vy - vs / 2, vs, vs);
  c.strokeStyle = light; c.lineWidth = 1.5; c.strokeRect(vx - vs / 2 + 0.5, vy - vs / 2 + 0.5, vs - 1, vs - 1);
  for (let k = 1; k < 4; k++) { c.strokeStyle = rgba(light, 0.5 - k * 0.12); c.strokeRect(vx - vs / 2 + 0.5 - k * 5, vy - vs / 2 + 0.5 + k * 5, vs - 1, vs - 1); }
  const n = 41 + (Math.floor(t * 0.5) % 9);
  c.font = `500 11px ${getComputedStyle(document.body).getPropertyValue('--font-plex-mono') || 'ui-monospace'}, monospace`;
  c.fillStyle = `rgba(${LINE},.75)`; c.textAlign = 'center';
  c.fillText('volume "data"', vx, vy + vs / 2 + 26);
  c.fillStyle = rgba(light, 0.95);
  c.fillText(`head c${n} → c${n + 1}`, vx, vy + vs / 2 + 44);
};

// ── sandboxes: cells cold-starting in calm waves ───────────────────────────
const sandboxes: Draw = (c, w, h, t, light) => {
  c.fillStyle = INK; c.fillRect(0, 0, w, h);
  const cell = Math.max(8, Math.round(h / 30)), gap = Math.round(cell * 0.5), p = cell + gap;
  const cols = Math.ceil(w / p) + 1, rows = Math.ceil(h / p) + 1;
  const origins = [[cols * 0.7, rows * 0.35], [cols * 0.4, rows * 0.75], [cols * 0.9, rows * 0.85]];
  for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
    const x = k * p, y = r * p, i = r * cols + k;
    let e = 0;
    origins.forEach(([ox, oy], j) => {
      const d = Math.hypot(k - ox, r - oy), wv = ((t * 0.7 + j * 1.7) * 7 - d) % 26;
      if (wv > 0 && wv < 3) e = Math.max(e, 1 - wv / 3);
    });
    const running = hash(i) < 0.12;
    if (running) { c.fillStyle = rgba(light, 0.55 + e * 0.45); c.fillRect(x, y, cell, cell); }
    else if (e > 0.02) { c.fillStyle = `rgba(${LINE},${0.06 + e * 0.6})`; c.fillRect(x, y, cell, cell); }
    else { c.strokeStyle = `rgba(${LINE},.1)`; c.strokeRect(x + 0.5, y + 0.5, cell - 1, cell - 1); }
  }
};

// ── inference: token streams ───────────────────────────────────────────────
const GLYPHS = 'abcdefghijklmnopqrstuvwxyz0123456789{}<>=_./';
const inference: Draw = (c, w, h, t, light) => {
  c.fillStyle = INK; c.fillRect(0, 0, w, h);
  const fs = Math.max(11, Math.round(h / 26)), cw = fs * 1.1, cols = Math.ceil(w / cw);
  c.font = `500 ${fs}px ${getComputedStyle(document.body).getPropertyValue('--font-plex-mono') || 'ui-monospace'}, monospace`;
  c.textAlign = 'center';
  for (let k = 0; k < cols; k++) {
    const speed = 0.35 + hash(k) * 0.9, len = 6 + Math.floor(hash(k + 7) * 14);
    const head = ((t * speed * 6 + hash(k + 3) * 40) % (h / fs + len)) | 0;
    for (let j = 0; j < len; j++) {
      const row = head - j;
      if (row < 0 || row * fs > h + fs) continue;
      const g = GLYPHS[(hash(k * 131 + row * 17 + Math.floor(t * 2 * (j === 0 ? 1 : 0))) * GLYPHS.length) | 0];
      c.fillStyle = j === 0 ? light : `rgba(${LINE},${Math.max(0, 0.5 - j / len * 0.5)})`;
      c.fillText(g, k * cw + cw / 2, row * fs);
    }
  }
};

const DRAW: Record<Kind, Draw> = { volumes, sandboxes, inference };

export default function ProductArt({ kind, light }: { kind: Kind; light: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const ctx = cv.getContext('2d'); if (!ctx) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 0, h = 0, raf = 0, on = false, last = 0;
    const t0 = performance.now();
    const size = () => {
      const r = cv.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, r.width); h = Math.max(1, r.height);
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      DRAW[kind](ctx, w, h, 4, light);
    };
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!on || still || now - last < 33) return;
      last = now; DRAW[kind](ctx, w, h, 4 + (now - t0) / 1000, light);
    };
    const ro = new ResizeObserver(size); ro.observe(cv);
    const io = new IntersectionObserver(([e]) => { on = e.isIntersecting; }); io.observe(cv);
    size(); raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); };
  }, [kind, light]);
  return <div className="pa"><canvas ref={ref} aria-hidden /></div>;
}
