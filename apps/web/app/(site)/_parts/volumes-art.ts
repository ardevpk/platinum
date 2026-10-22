// The Volumes banner: one volume, the shared floor every sandbox stands on.
//
// Seen from straight above, orthographic, no perspective: the volume is a
// glowing cobalt square at the centre (the face-centred mark, lit), and the
// fleet is tiled around it in concentric square rings, every cell tied to
// the ring inside it by a hairline, so every path leads to the same volume.
// "Always in sync" is a soft wave rippling outward ring by ring, lighting
// cells as the shared state reaches them. Commit pulses hop inward along the
// hairlines, and each arrival bumps the head readout. Every 9 s a handful of
// cells detach and slide aside into a second, smaller ring set: a fork.
//
// Geometry is precomputed per size (Path2D batches); each frame is stateless
// in t, so a still frame is just t = 4.

type Cell = { x: number; y: number; i: number; j: number; r: number; h: number; inX: number; inY: number };
type Geo = {
  w: number; h: number; cx: number; cy: number; p: number; s: number; maxR: number; r0: number;
  cells: Cell[]; links: Path2D; outlines: Path2D[]; fork: { src: Cell[]; fx: number; fy: number; fp: number };
};

const INK = '#0a0a0c', LINE = '232,232,236';
const SPACING = 2; // rings sit every other grid step, so they read as rings
const COMMIT_P = 2.6; // seconds a commit takes to hop from its cell to the volume
const COMMITS = 3; // commits in flight, staggered
const FORK_T = 9; // seconds per fork cycle

function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function hash(i: number) { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; }
const frac = (v: number) => v - Math.floor(v);
const ease = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v * v * (3 - 2 * v));

let cache: Geo | null = null;

function geometry(w: number, h: number): Geo {
  if (cache && cache.w === w && cache.h === h) return cache;
  const narrow = w < 640;
  const p = Math.max(narrow ? 9 : 12, Math.round(h / (narrow ? 18 : 21)));
  const s = Math.max(4, Math.round(p * 0.64));
  const cx = Math.round(w * (narrow ? 0.5 : 0.6)), cy = Math.round(h * 0.5);
  const reach = Math.ceil(Math.max(cx, w - cx, cy, h - cy) / p) + 1;
  const maxR = reach - (reach % SPACING);
  // the first ring stands back from the volume, leaving it a clear floor
  const r0 = narrow ? 6 : 5;

  const cells: Cell[] = [];
  const at = (i: number, j: number) => ({ x: cx + i * p, y: cy + j * p });
  for (let r = r0; r <= maxR; r += SPACING) {
    for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
      if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
      const { x, y } = at(i, j);
      if (x < -p || x > w + p || y < -p || y > h + p) continue;
      // the cell on the ring inside this one, along the line to the volume
      const ir = r === r0 ? 0 : r - SPACING;
      const ii = ir === 0 ? 0 : Math.round((i * ir) / r), ij = ir === 0 ? 0 : Math.round((j * ir) / r);
      const inner = at(ii, ij);
      cells.push({ x, y, i, j, r, h: hash((i + 500) * 1009 + (j + 500)), inX: inner.x, inY: inner.y });
    }
  }

  // every cell tied inward: one batched path of short hairlines
  const links = new Path2D();
  for (const c of cells) {
    const dx = c.inX - c.x, dy = c.inY - c.y, d = Math.hypot(dx, dy) || 1;
    const o = s * 0.55; // start and stop just outside the two cells
    links.moveTo(c.x + (dx / d) * o, c.y + (dy / d) * o);
    const stop = c.inX === cx && c.inY === cy ? p * 2.3 : o; // the core's own square, plus air
    links.lineTo(c.inX - (dx / d) * stop, c.inY - (dy / d) * stop);
  }

  // cell outlines in four brightness bands, brightest near the volume
  const outlines = [0, 1, 2, 3].map(() => new Path2D());
  for (const c of cells) {
    const band = Math.min(3, Math.floor((c.r / maxR) * 4));
    outlines[band].rect(c.x - s / 2 + 0.5, c.y - s / 2 + 0.5, s - 1, s - 1);
  }

  // the fork: eight cells of the second ring, upper right, slide into a small set
  const src = cells.filter((c) => c.r === r0 + 2 && c.i >= 2 && c.j <= 0).sort((a, b) => a.j - b.j || b.i - a.i).slice(0, 8);
  const fp = Math.round(p * 1.1);
  const fx = Math.min(w - fp * 4.5, cx + (w - cx) * (narrow ? 0.62 : 0.66));
  const fy = narrow ? h * 0.66 : Math.max(fp * 4.5, h * 0.3); // clear of the banner's top fade and index

  cache = { w, h, cx, cy, p, s, maxR, r0, cells, links, outlines, fork: { src, fx, fy, fp } };
  return cache;
}

/** The hop path from a cell to the volume, ring by ring. */
function hops(g: Geo, start: Cell) {
  const pts = [{ x: start.x, y: start.y }];
  let i = start.i, j = start.j, r = start.r;
  while (r > g.r0) {
    const ir = r - SPACING;
    i = Math.round((i * ir) / r); j = Math.round((j * ir) / r); r = ir;
    pts.push({ x: g.cx + i * g.p, y: g.cy + j * g.p });
  }
  pts.push({ x: g.cx, y: g.cy });
  return pts;
}

function along(pts: { x: number; y: number }[], u: number) {
  const segs = pts.length - 1, f = Math.min(segs - 1e-6, u * segs), k = Math.floor(f), e = f - k;
  return { x: pts[k].x + (pts[k + 1].x - pts[k].x) * e, y: pts[k].y + (pts[k + 1].y - pts[k].y) * e };
}

export function drawVolumes(c: CanvasRenderingContext2D, w: number, h: number, t: number, light: string, mono: string) {
  const g = geometry(w, h);
  const { cx, cy, p, s } = g;
  c.fillStyle = INK; c.fillRect(0, 0, w, h);

  // the light the floor stands in: a soft cobalt bloom around the volume
  const bloom = c.createRadialGradient(cx, cy, 0, cx, cy, Math.max(w, h) * 0.55);
  bloom.addColorStop(0, rgba(light, 0.28)); bloom.addColorStop(0.35, rgba(light, 0.07)); bloom.addColorStop(1, rgba(light, 0));
  c.fillStyle = bloom; c.fillRect(0, 0, w, h);

  // hairlines: every cell tied to the ring inside it
  c.lineWidth = 1;
  c.strokeStyle = `rgba(${LINE},.09)`;
  c.stroke(g.links);

  // the sync wave: two fronts rippling outward, ring by ring
  const span = g.maxR + 6 - g.r0;
  const fronts = [g.r0 - 3 + frac(t * 0.075) * span, g.r0 - 3 + frac(t * 0.075 + 0.5) * span];
  const lit = (r: number) => {
    let v = 0;
    for (const f of fronts) { const d = (r - f) / 2.2; if (d < 1.5 && d > -4) v = Math.max(v, Math.exp(-d * d) * (1 - (f - g.r0) / span)); }
    return v;
  };

  // cell outlines, then fills: a few cells always busy, the wave on top
  for (let b = 0; b < 4; b++) { c.strokeStyle = `rgba(${LINE},${0.46 - b * 0.08})`; c.stroke(g.outlines[b]); }
  for (const cl of g.cells) {
    const wv = lit(cl.r);
    const busy = cl.h < 0.24 ? 0.2 + 0.12 * Math.sin(t * 1.3 + cl.h * 40) : 0;
    const a = Math.max(busy, wv * 0.9);
    if (a < 0.02) continue;
    c.fillStyle = `rgba(${LINE},${a})`;
    c.fillRect(cl.x - s / 2 + 1, cl.y - s / 2 + 1, s - 2, s - 2);
  }

  // the wave fronts as square rings in cobalt, the shared state arriving
  c.lineWidth = 1;
  for (const f of fronts) {
    const R = f * p, a = 0.7 * (1 - (f - g.r0) / span);
    if (R < (g.r0 - 0.5) * p || a < 0.02) continue; // never through the volume's floor
    c.strokeStyle = rgba(light, a);
    c.strokeRect(Math.round(cx - R) + 0.5, Math.round(cy - R) + 0.5, Math.round(R * 2), Math.round(R * 2));
  }

  // commit pulses: cobalt, hopping inward along the hairlines; each arrival
  // bumps the head
  c.save();
  c.shadowColor = light; c.shadowBlur = 10;
  const outer = g.cells.filter((cl) => cl.r >= 6);
  for (let n = 0; n < COMMITS; n++) {
    const ph = t / COMMIT_P + n / COMMITS, idx = Math.floor(ph), u = frac(ph);
    const start = outer[Math.floor(hash(idx * 7 + n * 31) * outer.length)];
    if (!start) continue;
    const pts = hops(g, start);
    // the source cell flashes as it commits
    c.fillStyle = rgba(light, 0.85 * (1 - ease(u * 3)));
    c.fillRect(start.x - s / 2, start.y - s / 2, s, s);
    const head = along(pts, ease(u)), tail = along(pts, Math.max(0, ease(u) - 0.08));
    c.strokeStyle = rgba(light, 0.6); c.lineWidth = 1.5;
    c.beginPath(); c.moveTo(tail.x, tail.y); c.lineTo(head.x, head.y); c.stroke();
    c.fillStyle = light; c.fillRect(head.x - 2.5, head.y - 2.5, 5, 5);
  }
  c.restore();

  // the fork: a handful of cells detach and slide into a second, smaller set
  const f = frac(t / FORK_T);
  const slide = ease((f - 0.12) / 0.34), fade = 1 - ease((f - 0.84) / 0.14);
  const show = f > 0.12 ? fade : 0;
  if (show > 0.01 && g.fork.src.length) {
    const { fx, fy, fp } = g.fork, fs = Math.round(fp * 0.56);
    const plate = fp * 4.2;
    // the branch line from the volume, drawn as the cells leave
    c.setLineDash([3, 5]);
    c.strokeStyle = rgba(light, 0.45 * show); c.lineWidth = 1;
    c.beginPath(); c.moveTo(cx, cy); c.quadraticCurveTo(fx, cy, fx, fy + plate / 2); c.stroke();
    c.setLineDash([]);
    // a dark plate so the set reads over the floor
    const pa = show * ease((f - 0.3) / 0.15);
    if (pa > 0.01) {
      c.fillStyle = `rgba(10,10,12,${0.92 * pa})`;
      c.fillRect(fx - plate / 2, fy - plate / 2, plate, plate + fp * 1.4);
      c.strokeStyle = rgba(light, 0.4 * pa);
      c.strokeRect(Math.round(fx - plate / 2) + 0.5, Math.round(fy - plate / 2) + 0.5, Math.round(plate), Math.round(plate + fp * 1.4));
      // the fork's own volume and ring
      c.strokeStyle = rgba(light, 0.9 * pa); c.lineWidth = 1.2;
      c.strokeRect(Math.round(fx - fp * 0.6) + 0.5, Math.round(fy - fp * 0.6) + 0.5, Math.round(fp * 1.2), Math.round(fp * 1.2));
      c.fillStyle = rgba(light, pa); c.fillRect(fx - fp * 0.1, fy - fp * 0.1, fp * 0.2, fp * 0.2);
      c.font = `500 10px ${mono}, monospace`; c.textAlign = 'center';
      c.fillStyle = rgba(light, 0.9 * pa);
      c.fillText('fork exp', fx, fy + plate / 2 + fp * 0.95);
    }
    // the cells themselves, sliding from their ring to the fork's ring
    const slots = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
    g.fork.src.forEach((cl, k) => {
      const [si, sj] = slots[k % 8];
      const tx = fx + si * fp * 1.5, ty = fy + sj * fp * 1.5;
      const e = ease((slide - k * 0.04) / 0.72);
      const x = cl.x + (tx - cl.x) * e, y = cl.y + (ty - cl.y) * e, sz = s + (fs - s) * e;
      // its slot keeps its outline: a fork copies, the original stays
      c.fillStyle = rgba(light, (0.55 + 0.4 * hash(k)) * show);
      c.fillRect(x - sz / 2, y - sz / 2, sz, sz);
    });
  }

  // the volume: the face-centred square, lit, with two rings of its own glow
  const vs = Math.round(p * 2.8), vy = cy - Math.round(p * 0.8); // lifted: the readout sits under it
  c.save();
  c.shadowColor = light; c.shadowBlur = 26;
  c.fillStyle = rgba(light, 0.22);
  c.fillRect(cx - vs / 2, vy - vs / 2, vs, vs);
  c.restore();
  c.strokeStyle = rgba(light, 0.12); c.lineWidth = 1;
  c.strokeRect(Math.round(cx - vs / 2 - p * 0.8) + 0.5, Math.round(vy - vs / 2 - p * 0.8) + 0.5, Math.round(vs + p * 1.6), Math.round(vs + p * 1.6));
  c.strokeStyle = rgba(light, 0.25);
  c.strokeRect(Math.round(cx - vs / 2 - p * 0.35) + 0.5, Math.round(vy - vs / 2 - p * 0.35) + 0.5, Math.round(vs + p * 0.7), Math.round(vs + p * 0.7));
  c.save(); c.shadowColor = light; c.shadowBlur = 14;
  c.strokeStyle = light; c.lineWidth = 1.5;
  c.strokeRect(Math.round(cx - vs / 2) + 0.75, Math.round(vy - vs / 2) + 0.75, vs - 1.5, vs - 1.5);
  c.fillStyle = light; c.fillRect(Math.round(cx - vs / 12), Math.round(vy - vs / 12), Math.round(vs / 6), Math.round(vs / 6));
  c.restore();

  // readout under the volume, on a small ink plate so it reads over the floor
  const head = 40 + Math.floor((t * COMMITS) / COMMIT_P);
  const ry = vy + vs / 2 + p * 0.9;
  c.font = `500 11px ${mono}, monospace`; c.textAlign = 'center'; c.textBaseline = 'top';
  c.fillStyle = `rgba(${LINE},.85)`;
  c.fillText('volume "data"', cx, ry + 3);
  c.fillStyle = light;
  c.fillText(`head c${head} → c${head + 1}`, cx, ry + 19);
  c.textBaseline = 'alphabetic';
}
