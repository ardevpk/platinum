// The Volumes banner: one volume, an endless fleet in sync with it.
//
// The volume is a glowing cobalt slab at left-centre and the vanishing point
// of the whole picture: thousands of sandbox cells recede into it, row by row,
// so every row is literally a path to the volume. Sync pulses run outward
// along the rows continuously ("always in sync"); commit pulses run back in,
// and each arrival bumps the head readout. Every few seconds a handful of
// cells fork off into a second, smaller cobalt cluster (a branch).
//
// Geometry is precomputed per size; each frame is stateless in t.

type Cell = { x: number; y: number; s: number; d: number; i: number; row: number };
type Geo = { w: number; h: number; vx: number; vy: number; cells: Cell[]; rows: { ex: number; ey: number }[]; fx: number; fy: number };

const INK = '#0a0a0c', LINE = '232,232,236';
const K = 64; // depth slices
const COMMIT_P = 2.4; // seconds a commit pulse takes to reach the volume
const COMMITS = 3; // commits in flight, staggered

function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function hash(i: number) { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; }
const frac = (v: number) => v - Math.floor(v);

let cache: Geo | null = null;

function geometry(w: number, h: number): Geo {
  if (cache && cache.w === w && cache.h === h) return cache;
  const narrow = w < 640;
  const vx = w * (narrow ? 0.3 : 0.52), vy = h * 0.5;
  const R = narrow ? 16 : 26; // rows
  const span = (s: number) => h * (0.05 + 1.9 * s); // vertical extent of a slice
  const xs: number[] = [];
  for (let k = 0; k <= K; k++) { const s = Math.pow(k / K, 1.7); xs.push(vx + 10 + (w * 1.04 - vx - 10) * s); }
  const cells: Cell[] = [];
  for (let k = 1; k < K; k++) {
    const s = Math.pow(k / K, 1.7), x = xs[k], dx = xs[k + 1] - x, sp = span(s), rg = sp / R;
    const size = Math.max(1.2, Math.min(dx * 0.6, rg * 0.62));
    for (let r = 0; r < R; r++) {
      const y = vy - sp / 2 + rg * (r + 0.5);
      if (y < -size || y > h + size) continue;
      cells.push({ x: x - size / 2, y: y - size / 2, s: size, d: k / K, i: k * 131 + r, row: r });
    }
  }
  const rows = Array.from({ length: R }, (_, r) => {
    const sp = span(1.0), y = vy - sp / 2 + (sp / R) * (r + 0.5);
    return { ex: w * 1.04, ey: y };
  });
  cache = { w, h, vx, vy, cells, rows, fx: vx + (w - vx) * 0.42, fy: h * 0.14 };
  return cache;
}

/** Position along row r at depth u (0 = the volume, 1 = past the right edge). */
function along(g: Geo, r: number, u: number) {
  const e = g.rows[r];
  const s = Math.pow(u, 1.7);
  return { x: g.vx + 10 + (e.ex - g.vx - 10) * s, y: g.vy + (e.ey - g.vy) * s, k: s };
}

export function drawVolumes(c: CanvasRenderingContext2D, w: number, h: number, t: number, light: string, mono: string) {
  const g = geometry(w, h);
  c.fillStyle = INK; c.fillRect(0, 0, w, h);

  // a soft cobalt bloom around the volume, the light the fleet runs on
  const bloom = c.createRadialGradient(g.vx, g.vy, 0, g.vx, g.vy, h * 0.9);
  bloom.addColorStop(0, rgba(light, 0.22)); bloom.addColorStop(0.35, rgba(light, 0.06)); bloom.addColorStop(1, rgba(light, 0));
  c.fillStyle = bloom; c.fillRect(0, 0, w, h);

  // rows: every row is a path to the volume, with data flowing outward
  c.lineWidth = 1;
  c.strokeStyle = `rgba(${LINE},.07)`;
  c.beginPath();
  for (const e of g.rows) { c.moveTo(g.vx, g.vy); c.lineTo(e.ex, e.ey); }
  c.stroke();
  c.setLineDash([2, 14]); c.lineDashOffset = -t * 26;
  c.strokeStyle = rgba(light, 0.22);
  c.beginPath();
  for (const e of g.rows) { c.moveTo(g.vx, g.vy); c.lineTo(e.ex, e.ey); }
  c.stroke();
  c.setLineDash([]);

  // the fleet: hairline cells by depth bucket; some running; commit sources lit
  const fork = frac(t / 9); // 0..1 every 9 s; the branch shows from .5 to .95
  const forkA = fork > 0.5 && fork < 0.95 ? Math.sin(((fork - 0.5) / 0.45) * Math.PI) : 0;
  for (let b = 0; b < 5; b++) {
    c.strokeStyle = `rgba(${LINE},${0.08 + b * 0.05})`;
    c.beginPath();
    for (const cl of g.cells) {
      if (Math.min(4, Math.floor(cl.d * 5)) !== b || cl.s < 2.4) continue;
      c.rect(cl.x + 0.5, cl.y + 0.5, cl.s - 1, cl.s - 1);
    }
    c.stroke();
  }
  for (const cl of g.cells) {
    const hsh = hash(cl.i);
    if (cl.s < 2.4) { c.fillStyle = `rgba(${LINE},${0.12 + cl.d * 0.3})`; c.fillRect(cl.x, cl.y, cl.s, cl.s); continue; }
    // a sync pulse passing over this row lights the cell briefly
    const wave = frac(t * 0.32 + hash(cl.row + 400) - cl.d * 1.2);
    const pass = wave < 0.06 ? 1 - wave / 0.06 : 0;
    if (hsh < 0.035) { c.fillStyle = rgba(light, 0.75 + 0.25 * Math.sin(t * 2 + cl.i)); c.fillRect(cl.x, cl.y, cl.s, cl.s); }
    else if (hsh < 0.22 || pass > 0.1) { c.fillStyle = `rgba(${LINE},${0.1 + pass * 0.55 + (hsh < 0.22 ? 0.08 : 0)})`; c.fillRect(cl.x + 1, cl.y + 1, cl.s - 2, cl.s - 2); }
  }

  // sync pulses: bright heads running outward along every row
  for (let r = 0; r < g.rows.length; r++) {
    for (let j = 0; j < 2; j++) {
      const u = frac(t * (0.09 + hash(r * 3 + j) * 0.06) + hash(r + j * 77));
      const p = along(g, r, u);
      const sz = 1.2 + p.k * 4;
      c.fillStyle = `rgba(${LINE},${0.25 + 0.6 * (1 - u)})`;
      c.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
    }
  }

  // commit pulses: cobalt, travelling back in; each arrival bumps the head
  c.save();
  c.shadowColor = light; c.shadowBlur = 10;
  for (let n = 0; n < COMMITS; n++) {
    const ph = t / COMMIT_P + n / COMMITS, idx = Math.floor(ph), u = 1 - frac(ph) * 0.92;
    const r = Math.floor(hash(idx * 7 + n) * g.rows.length);
    const p = along(g, r, u * 0.85);
    const sz = 2 + p.k * 5;
    c.fillStyle = light; c.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
    // a short trail behind it
    c.strokeStyle = rgba(light, 0.5); c.lineWidth = 1;
    const q = along(g, r, Math.min(1, u * 0.85 + 0.08));
    c.beginPath(); c.moveTo(p.x, p.y); c.lineTo(q.x, q.y); c.stroke();
  }
  c.restore();

  // the branch: a few cells fork into a second, smaller cobalt cluster
  if (forkA > 0.01) {
    const pick = g.cells.filter((cl) => cl.s > 5 && hash(cl.i + Math.floor(t / 9) * 13) < 0.012).slice(0, 9);
    c.strokeStyle = rgba(light, 0.45 * forkA); c.lineWidth = 1;
    c.beginPath();
    for (const cl of pick) {
      const sx = cl.x + cl.s / 2, sy = cl.y + cl.s / 2;
      c.moveTo(sx, sy); c.bezierCurveTo(sx, (sy + g.fy) / 2, g.fx, (sy + g.fy) / 2, g.fx, g.fy);
    }
    c.stroke();
    const fs = Math.max(7, h * 0.03);
    // a dark plate behind the branch so it reads over the field
    c.fillStyle = `rgba(10,10,12,${0.92 * forkA})`;
    c.fillRect(g.fx - fs * 2.6, g.fy - fs * 2.6, fs * 11.5, fs * 5.2);
    c.strokeStyle = rgba(light, 0.35 * forkA); c.lineWidth = 1;
    c.strokeRect(g.fx - fs * 2.6 + 0.5, g.fy - fs * 2.6 + 0.5, fs * 11.5 - 1, fs * 5.2 - 1);
    for (let i = 0; i < 9; i++) {
      const ax = g.fx + ((i % 3) - 1) * fs * 1.5, ay = g.fy + (Math.floor(i / 3) - 1) * fs * 1.5;
      c.fillStyle = rgba(light, (0.35 + 0.55 * hash(i)) * forkA); c.fillRect(ax - fs / 2, ay - fs / 2, fs, fs);
    }
    c.font = `500 10px ${mono}, monospace`; c.textAlign = 'left';
    c.fillStyle = rgba(light, 0.9 * forkA);
    c.fillText('fork  exp', g.fx + fs * 2.6, g.fy + 4);
  }

  // the volume: an extruded cobalt block in hairline, glowing from inside
  const vs = Math.min(64, h * 0.19), L = 6, step = vs * 0.09;
  c.save();
  c.shadowColor = light; c.shadowBlur = 22;
  c.fillStyle = rgba(light, 0.16);
  c.fillRect(g.vx - vs / 2, g.vy - vs / 2, vs, vs);
  c.restore();
  for (let k = L; k >= 1; k--) {
    c.strokeStyle = rgba(light, 0.12 + (L - k) * 0.06); c.lineWidth = 1;
    c.strokeRect(g.vx - vs / 2 - k * step + 0.5, g.vy - vs / 2 + k * step + 0.5, vs - 1, vs - 1);
  }
  c.strokeStyle = rgba(light, 0.35);
  c.beginPath();
  for (const [cx, cy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const x = g.vx + (cx * vs) / 2, y = g.vy + (cy * vs) / 2;
    c.moveTo(x, y); c.lineTo(x - L * step, y + L * step);
  }
  c.stroke();
  c.save(); c.shadowColor = light; c.shadowBlur = 14;
  c.strokeStyle = light; c.lineWidth = 1.5;
  c.strokeRect(g.vx - vs / 2 + 0.75, g.vy - vs / 2 + 0.75, vs - 1.5, vs - 1.5);
  c.fillStyle = light; c.fillRect(g.vx - vs / 12, g.vy - vs / 12, vs / 6, vs / 6);
  c.restore();

  // readout: the volume and its head, bumped by each arriving commit
  const head = 40 + Math.floor((t * COMMITS) / COMMIT_P);
  c.font = `500 11px ${mono}, monospace`; c.textAlign = 'center';
  c.fillStyle = `rgba(${LINE},.8)`;
  c.fillText('volume "data"', g.vx - 12, g.vy + vs / 2 + 44);
  c.fillStyle = light;
  c.fillText(`head c${head} → c${head + 1}`, g.vx - 12, g.vy + vs / 2 + 62);
}
