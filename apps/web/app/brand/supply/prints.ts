// PLATINUM Supply print files. Every garment print is composed here on a
// canvas from the brand's seeded plates, so the mockup, the flat artwork on
// the product page and the downloadable print file are one picture at three
// sizes. Prints for dark garments are transparent: plates that should float
// on the cotton (the globe, the lattice, the boot field) are luminance-keyed,
// plates meant to read as photo tiles keep their ink ground.

import { GENERATORS, INK, rgba, rng, type GenId } from '../_kit/gen';

export type Fonts = { mono: string; wide: string; serif: string; sans: string };

export function readFonts(): Fonts {
  const el = document.querySelector('.bb') as HTMLElement | null;
  const cs = getComputedStyle(el ?? document.body);
  const v = (n: string, fb: string) => {
    const x = cs.getPropertyValue(n).trim();
    return x ? `${x}, ${fb}` : fb;
  };
  return {
    mono: v('--font-jetbrains', "'JetBrains Mono', ui-monospace, monospace"),
    wide: v('--font-michroma', "'Michroma', sans-serif"),
    serif: v('--font-instrument', "'Instrument Serif', Georgia, serif"),
    sans: v('--font-inter', 'Inter, Helvetica, sans-serif'),
  };
}

const VIOLET = '#8b7bff', PHOSPHOR = '#4dff9a', COBALT = '#3d6bff', EMBER = '#ff5b35', BARE = '#e8e8ec';
const WHITE = '#ededf0';

type C = CanvasRenderingContext2D;
type LS = C & { letterSpacing: string };

// ── primitives ────────────────────────────────────────────────────────────

function plate(ctx: C, gen: GenId, x: number, y: number, w: number, h: number, seed: number, accent: string, t = 4) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath(); ctx.rect(0, 0, w, h); ctx.clip();
  GENERATORS[gen].draw({ ctx, w, h, seed, t, accent });
  ctx.restore();
}

/** Draw a plate, then key its ink ground out so it floats on dark cotton. */
function keyedPlate(ctx: C, gen: GenId, x: number, y: number, w: number, h: number, seed: number, accent: string, t = 4, gain = 1, zoom = 1) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  const k = c.getContext('2d')!;
  // zoom > 1 draws a larger virtual plate scaled down: finer cells, same frame
  k.scale(1 / zoom, 1 / zoom);
  GENERATORS[gen].draw({ ctx: k, w: c.width * zoom, h: c.height * zoom, seed, t, accent });
  const img = k.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] - 11, g = d[i + 1] - 11, b = d[i + 2] - 13;
    const m = Math.max(r, g, b);
    if (m <= 4) { d[i + 3] = 0; continue; }
    const a = Math.min(1, (m / 230) * gain);
    d[i] = Math.min(255, r / a); d[i + 1] = Math.min(255, g / a); d[i + 2] = Math.min(255, b / a);
    d[i + 3] = Math.round(a * 255);
  }
  k.putImageData(img, 0, 0);
  ctx.drawImage(c, x, y, w, h);
}

function text(ctx: C, s: string, x: number, y: number, o: { font: string; color: string; align?: CanvasTextAlign; ls?: number; base?: CanvasTextBaseline }) {
  ctx.font = o.font;
  ctx.fillStyle = o.color;
  ctx.textAlign = o.align ?? 'left';
  ctx.textBaseline = o.base ?? 'alphabetic';
  (ctx as LS).letterSpacing = `${o.ls ?? 0}px`;
  ctx.fillText(s, x, y);
  (ctx as LS).letterSpacing = '0px';
}

function hair(ctx: C, pts: [number, number][], color: string, lw: number) {
  ctx.strokeStyle = color; ctx.lineWidth = lw;
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
}

/** The face-centred mark: a square with its centre atom knocked out. */
export function mark(ctx: C, x: number, y: number, s: number, fg: string, bg: string) {
  ctx.fillStyle = fg; ctx.fillRect(x, y, s, s);
  ctx.fillStyle = bg; ctx.fillRect(x + s * 5 / 12, y + s * 5 / 12, s / 6, s / 6);
}

/** Isometric unit cell, line drawing. faces = draw the face-centre atoms. */
function isoCell(ctx: C, cx: number, cy: number, s: number, color: string, lw: number, faces = true, dots = true) {
  const ax = s * 0.866, ay = s * 0.5;
  const P = (i: number, j: number, k: number): [number, number] => [cx + (i - j) * ax, cy + (i + j) * ay - k * s];
  const corners: [number, number, number][] = [];
  for (let m = 0; m < 8; m++) corners.push([m & 1, (m >> 1) & 1, (m >> 2) & 1]);
  ctx.lineWidth = lw;
  for (let m = 0; m < 8; m++) for (const bit of [1, 2, 4]) if (!(m & bit)) {
    const a = corners[m], b = corners[m | bit];
    const hidden = (a[0] === 1 && a[1] === 1 && a[2] === 0) || (b[0] === 1 && b[1] === 1 && b[2] === 0);
    ctx.setLineDash(hidden ? [lw * 3, lw * 3] : []);
    ctx.strokeStyle = hidden ? rgba(color.startsWith('#') ? color : '#ffffff', 0.45) : color;
    const p = P(a[0], a[1], a[2]), q = P(b[0], b[1], b[2]);
    ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke();
  }
  ctx.setLineDash([]);
  if (!dots) return;
  const dot = (p: [number, number], r: number, fill: boolean) => {
    ctx.beginPath(); ctx.rect(p[0] - r, p[1] - r, r * 2, r * 2);
    if (fill) { ctx.fillStyle = color; ctx.fill(); } else { ctx.strokeStyle = color; ctx.stroke(); }
  };
  corners.forEach((c) => dot(P(c[0], c[1], c[2]), s * 0.035, true));
  if (faces) {
    ([[0.5, 0.5, 0], [0.5, 0.5, 1], [0.5, 0, 0.5], [0, 0.5, 0.5], [1, 0.5, 0.5], [0.5, 1, 0.5]] as [number, number, number][])
      .forEach((f, i) => dot(P(f[0], f[1], f[2]), s * 0.05, i !== 0));
  }
}

/** Periodic-table tile: 78 / Pt / Platinum / 195.084. */
function elementTile(ctx: C, x: number, y: number, s: number, fg: string, F: Fonts) {
  ctx.strokeStyle = fg; ctx.lineWidth = Math.max(1, s * 0.012);
  ctx.strokeRect(x, y, s, s);
  text(ctx, '78', x + s * 0.08, y + s * 0.17, { font: `500 ${s * 0.11}px ${F.mono}`, color: fg });
  text(ctx, 'Pt', x + s / 2, y + s * 0.62, { font: `400 ${s * 0.36}px ${F.wide}`, color: fg, align: 'center' });
  text(ctx, 'Platinum', x + s / 2, y + s * 0.78, { font: `400 ${s * 0.1}px ${F.serif}`, color: fg, align: 'center' });
  text(ctx, '195.084', x + s / 2, y + s * 0.91, { font: `500 ${s * 0.075}px ${F.mono}`, color: fg, align: 'center', ls: s * 0.006 });
}

/** F(hkl) = f[1 + e^{iπ(h+k)} + e^{iπ(h+l)} + e^{iπ(k+l)}], set by hand. */
function structureFactor(ctx: C, x: number, y: number, size: number, color: string, F: Fonts) {
  const it = (px: number) => `italic 400 ${px}px ${F.serif}`;
  const rm = (px: number) => `400 ${px}px ${F.serif}`;
  const runs: [string, 'b' | 'sup' | 'big', boolean][] = [
    ['F(', 'b', false], ['hkl', 'b', true], [')  =  ', 'b', false], ['f', 'b', true], ['[', 'big', false],
    ['1  +  ', 'b', false], ['e', 'b', true], ['iπ(h+k)', 'sup', true],
    ['  +  ', 'b', false], ['e', 'b', true], ['iπ(h+l)', 'sup', true],
    ['  +  ', 'b', false], ['e', 'b', true], ['iπ(k+l)', 'sup', true], [']', 'big', false],
  ];
  ctx.fillStyle = color; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
  let cx = x;
  for (const [s, kind, ital] of runs) {
    const px = kind === 'sup' ? size * 0.58 : kind === 'big' ? size * 1.9 : size;
    ctx.font = ital ? it(px) : rm(px);
    const dy = kind === 'sup' ? -size * 0.48 : kind === 'big' ? size * 0.3 : 0;
    ctx.fillText(s, cx, y + dy);
    cx += ctx.measureText(s).width + (kind === 'big' ? size * 0.1 : 0);
  }
  return cx - x;
}

function caption(ctx: C, s: string, x: number, y: number, u: number, F: Fonts, color = rgba(WHITE, 0.82), align: CanvasTextAlign = 'left') {
  text(ctx, s, x, y, { font: `500 ${u * 9}px ${F.mono}`, color, align, ls: u * 0.4 });
}

// photo-tile: a plate with a thin paper frame, like a print pasted on
function tile(ctx: C, gen: GenId, x: number, y: number, w: number, h: number, seed: number, accent: string, frame: number) {
  if (frame > 0) { ctx.fillStyle = '#e9e9ea'; ctx.fillRect(x - frame, y - frame, w + frame * 2, h + frame * 2); }
  plate(ctx, gen, x, y, w, h, seed, accent);
}

// ── 1. Specimen 78 Hoodie ─────────────────────────────────────────────────

function hoodieBack(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000;
  // fig. 1: the light field, wide, top-left
  plate(ctx, 'dither', 40 * u, 150 * u, 560 * u, 260 * u, 31, COBALT);
  caption(ctx, 'fig. 1  light field, sampled', 40 * u, 432 * u, u, F);

  // lifecycle grammar diagram under fig. 1
  const tree = (x: number, y: number, top: string, leaves: string[]) => {
    text(ctx, top, x, y, { font: `600 ${12 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: u });
    const span = 70 * u * (leaves.length - 1);
    hair(ctx, [[x, y + 6 * u], [x, y + 16 * u]], WHITE, 1.2 * u);
    hair(ctx, [[x - span / 2, y + 16 * u], [x + span / 2, y + 16 * u]], WHITE, 1.2 * u);
    leaves.forEach((l, i) => {
      const lx = x - span / 2 + i * 70 * u;
      hair(ctx, [[lx, y + 16 * u], [lx, y + 26 * u]], WHITE, 1.2 * u);
      text(ctx, l, lx, y + 40 * u, { font: `500 ${10.5 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: u * 0.6 });
    });
  };
  tree(170 * u, 470 * u, 'SANDBOX', ['BOOT', 'RUN', 'STOP']);
  tree(410 * u, 470 * u, 'SNAPSHOT', ['FREEZE', 'FORK', 'RESUME', 'KILL']);
  text(ctx, 'Agents in a Sandbox', 170 * u, 540 * u, { font: `italic 400 ${15 * u}px ${F.serif}`, color: WHITE, align: 'center' });
  text(ctx, 'Sandboxes in a Fleet', 410 * u, 540 * u, { font: `italic 400 ${15 * u}px ${F.serif}`, color: WHITE, align: 'center' });

  // right column: field notes + vertical strip of five plates
  const notes = [
    'Here 4 atoms make a unit cell.',
    'If a cell is a sandbox, a crystal',
    'is a fleet: identical, isolated,',
    'packed as tight as matter allows.',
    '',
    'Fork one cell and you have two.',
    'Fork every cell and the crystal',
    'doubles while you watch.',
  ];
  notes.forEach((l, i) => text(ctx, l, 640 * u, 160 * u + i * 15 * u, { font: `400 ${10.5 * u}px ${F.mono}`, color: rgba(WHITE, 0.9) }));
  const strip: [GenId, number, string][] = [['lattice', 78, VIOLET], ['streaks', 12, BARE], ['contour', 4, PHOSPHOR], ['circuit', 19, EMBER], ['globe', 6, COBALT]];
  strip.forEach(([g, s, a], i) => tile(ctx, g, 820 * u, 140 * u + i * 128 * u, 140 * u, 120 * u, s, a, 4 * u));
  caption(ctx, 'fig. 3 — fig. 7', 960 * u, 800 * u, u, F, rgba(WHITE, 0.82), 'right');

  // fig. 2 lattice + cube line drawing
  plate(ctx, 'lattice', 300 * u, 600 * u, 260 * u, 190 * u, 7, VIOLET);
  caption(ctx, 'fig. 2  unit cell, a = 3.92 Å', 300 * u, 812 * u, u, F);
  isoCell(ctx, 680 * u, 610 * u, 80 * u, WHITE, 1.4 * u);
  text(ctx, 'FCC  ·  Fm3̄m', 680 * u, 800 * u, { font: `500 ${10 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: u * 0.8 });

  // left strip: three framed tiles
  const left: [GenId, number, string][] = [['ridges', 3, EMBER], ['boot', 21, PHOSPHOR], ['contour', 40, COBALT]];
  left.forEach(([g, s, a], i) => tile(ctx, g, 50 * u, 620 * u + i * 150 * u, 180 * u, 130 * u, s, a, 4 * u));
  caption(ctx, 'telemetry  /  boot  /  survey', 50 * u, 1092 * u, u, F);

  // hierarchy diagram: host → vm → process
  const box = (x: number, y: number, w: number, label: string) => {
    ctx.strokeStyle = WHITE; ctx.lineWidth = 1.3 * u; ctx.strokeRect(x, y, w, 26 * u);
    text(ctx, label, x + w / 2, y + 17.5 * u, { font: `600 ${10.5 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: u * 0.6 });
  };
  const bx = 300 * u, by = 880 * u;
  ctx.strokeStyle = WHITE; ctx.lineWidth = 1.3 * u; ctx.strokeRect(bx, by, 330 * u, 200 * u);
  box(bx + 125 * u, by + 18 * u, 80 * u, 'HOST');
  [0, 1, 2].forEach((i) => {
    const x = bx + 20 * u + i * 105 * u;
    hair(ctx, [[bx + 165 * u, by + 44 * u], [bx + 165 * u, by + 62 * u], [x + 40 * u, by + 62 * u], [x + 40 * u, by + 78 * u]], WHITE, 1.3 * u);
    box(x, by + 78 * u, 80 * u, `VM ${i + 1}`);
    [0, 1].forEach((j) => {
      const px = x + j * 44 * u;
      hair(ctx, [[x + 40 * u, by + 104 * u], [px + 18 * u, by + 120 * u]], WHITE, 1.1 * u);
      box(px, by + 120 * u, 36 * u, 'P');
    });
  });
  text(ctx, 'Seen from outside, a sandbox is a', bx + 10 * u, by + 175 * u, { font: `400 ${10 * u}px ${F.mono}`, color: WHITE });
  text(ctx, 'computer. Seen from inside, it is all there is.', bx + 10 * u, by + 189 * u, { font: `400 ${10 * u}px ${F.mono}`, color: WHITE });

  tile(ctx, 'circuit', 660 * u, 900 * u, 150 * u, 120 * u, 8, PHOSPHOR, 4 * u);
  tile(ctx, 'streaks', 818 * u, 900 * u, 150 * u, 120 * u, 66, EMBER, 4 * u);
  caption(ctx, 'packets in flight  ·  hosts receding', 660 * u, 1046 * u, u, F);

  // colophon
  mark(ctx, 40 * u, 1200 * u, 14 * u, WHITE, INK);
  caption(ctx, 'PLATINUM  /  SPECIMEN 78  /  RESEARCH COLLAGE  /  2026', 64 * u, 1212 * u, u, F, rgba(WHITE, 0.7));
}

function hoodieHood(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 700;
  // green patch with the element tile in black
  const px = 440 * u, py = 120 * u, pw = 170 * u, ph = 250 * u;
  ctx.fillStyle = '#63e85c'; ctx.fillRect(px, py, pw, ph);
  elementTile(ctx, px + 20 * u, py + 18 * u, 130 * u, '#0c0c0c', F);
  isoCell(ctx, px + 60 * u, py + 180 * u, 24 * u, '#0c0c0c', 1.4 * u);
  ['PT', '78', '2026'].forEach((s, i) => text(ctx, s, px + pw - 14 * u, py + 186 * u + i * 16 * u, { font: `500 ${12 * u}px ${F.mono}`, color: '#0c0c0c', align: 'right', ls: u }));

  // the structure factor, rising up the hood in ember
  ctx.save();
  ctx.translate(250 * u, 1150 * u);
  ctx.rotate(-Math.PI / 2);
  structureFactor(ctx, 0, 0, 60 * u, EMBER, F);
  ctx.restore();
}

function hoodieSleeve(ctx: C, W: number, H: number) {
  const u = W / 300;
  const s: [GenId, number, string][] = [['ridges', 9, EMBER], ['lattice', 2, VIOLET], ['globe', 14, COBALT]];
  s.forEach(([g, seed, a], i) => tile(ctx, g, 22 * u, 22 * u + i * 390 * u, 256 * u, 350 * u, seed, a, 10 * u));
}

// ── 2. The Isolation Stack Tee ────────────────────────────────────────────

function stackBack(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000;
  text(ctx, 'the isolation stack', 500 * u, 70 * u, { font: `400 ${26 * u}px ${F.serif}`, color: WHITE, align: 'center' });
  // eight cells, chained
  for (let i = 0; i < 8; i++) {
    const cx = 255 * u + i * 70 * u;
    isoCell(ctx, cx, 112 * u, 26 * u, WHITE, 1.4 * u, i % 2 === 0, false);
    if (i < 7) hair(ctx, [[cx + 23 * u, 125 * u], [cx + 47 * u, 125 * u]], WHITE, 3 * u);
    text(ctx, `fig.${i + 1}`, cx, 168 * u, { font: `400 ${14 * u}px ${F.serif}`, color: WHITE, align: 'center' });
  }

  // the planet, keyed onto the cotton
  keyedPlate(ctx, 'globe', 120 * u, 190 * u, 760 * u, 760 * u, 41, PHOSPHOR, 2, 2.6);
  const label = (x: number, y: number, a: string, b: string, size = 30) => {
    text(ctx, a, x, y, { font: `400 ${size * u}px ${F.sans}`, color: WHITE, align: 'center' });
    text(ctx, b, x, y + size * 0.95 * u, { font: `400 ${size * 0.68 * u}px ${F.sans}`, color: rgba(WHITE, 0.9), align: 'center' });
  };
  label(500 * u, 300 * u, 'Hardware Isolation', 'The MicroVM as a Boundary');
  label(165 * u, 470 * u, 'Snapshot & Fork', 'Time as a Filesystem', 26);
  label(835 * u, 470 * u, 'Egress Control', 'Every Packet Accounted For', 26);
  label(500 * u, 840 * u, '400 ms', 'The Speed of a Thought');
  ctx.shadowColor = 'rgba(0,0,0,0.9)'; ctx.shadowBlur = 18 * u;
  text(ctx, 'Planetary', 500 * u, 560 * u, { font: `500 ${64 * u}px ${F.sans}`, color: WHITE, align: 'center' });
  text(ctx, 'Sandbox', 500 * u, 632 * u, { font: `500 ${64 * u}px ${F.sans}`, color: WHITE, align: 'center' });
  ctx.shadowBlur = 0;

  // eight layers
  const layers: [string, GenId, number, string][] = [
    ['Kernel layer', 'contour', 11, PHOSPHOR], ['Hypervisor layer', 'lattice', 23, VIOLET],
    ['Network layer', 'circuit', 5, COBALT], ['Storage layer', 'streaks', 17, EMBER],
    ['Scheduler layer', 'boot', 29, PHOSPHOR], ['API layer', 'ridges', 31, BARE],
    ['Agent layer', 'dither', 37, VIOLET], ['Human layer', 'globe', 43, EMBER],
  ];
  layers.forEach(([name, g, seed, a], i) => {
    const col = i % 4, row = Math.floor(i / 4);
    const x = 90 * u + col * 210 * u, y = 1020 * u + row * 215 * u;
    plate(ctx, g, x, y + 22 * u, 190 * u, 150 * u, seed, a);
    text(ctx, name, x, y + 14 * u, { font: `400 ${15 * u}px ${F.serif}`, color: WHITE });
    text(ctx, `fig.${i + 1}`, x + 190 * u, y + 14 * u, { font: `400 ${14 * u}px ${F.serif}`, color: WHITE, align: 'right' });
  });
}

// ── 3. Lattice Tee ────────────────────────────────────────────────────────

function latticeBack(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000;
  // drawn oversize and cropped by the print edge: the crystal runs off the frame
  keyedPlate(ctx, 'lattice', -120 * u, -60 * u, 1240 * u, 1160 * u, 78, VIOLET, 3, 3.6);
  text(ctx, 'Pt  ·  78  ·  195.084  ·  FCC  ·  a = 3.92 Å', 500 * u, 1150 * u, { font: `500 ${26 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: 3 * u });
  hair(ctx, [[180 * u, 1190 * u], [820 * u, 1190 * u]], rgba(WHITE, 0.6), 1.5 * u);
  text(ctx, 'PLATINUM', 500 * u, 1250 * u, { font: `400 ${22 * u}px ${F.wide}`, color: WHITE, align: 'center', ls: 6 * u });
}

function chestMark(ctx: C, W: number) {
  const u = W / 400;
  mark(ctx, 150 * u, 50 * u, 100 * u, WHITE, 'rgba(0,0,0,0)');
  ctx.clearRect(150 * u + 100 * u * 5 / 12, 50 * u + 100 * u * 5 / 12, 100 * u / 6, 100 * u / 6);
}

// ── 4. Cold Start Tee ─────────────────────────────────────────────────────

function coldBack(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000;
  // a boot chart: each row is one sandbox, each cell 20 ms; lit cells are
  // time to running. Every row lands within a cell or two of 400 ms.
  const cols = 24, rows = 20, gx = 60 * u, gy = 70 * u, p = (880 * u) / cols, s = p * 0.78;
  const r = rng(400);
  for (let j = 0; j < rows; j++) {
    const done = 19 + Math.round((r() + r() + r() - 1.5) * 1.6);
    for (let i = 0; i < cols; i++) {
      const x = gx + i * p, y = gy + j * p;
      if (i < done) {
        ctx.fillStyle = i === done - 1 ? PHOSPHOR : rgba(PHOSPHOR, 0.25 + 0.6 * (i / done));
        ctx.fillRect(x, y, s, s);
      } else {
        ctx.strokeStyle = rgba(WHITE, 0.28); ctx.lineWidth = 1.2 * u;
        ctx.strokeRect(x + 0.6 * u, y + 0.6 * u, s - 1.2 * u, s - 1.2 * u);
      }
    }
  }
  const ax = gy + rows * p + 18 * u;
  hair(ctx, [[gx, ax], [gx + cols * p - (p - s), ax]], rgba(WHITE, 0.6), 1.5 * u);
  for (const [i, l] of [[0, '0'], [10, '200'], [20, '400 ms']] as const) {
    hair(ctx, [[gx + i * p, ax - 8 * u], [gx + i * p, ax + 8 * u]], rgba(WHITE, 0.6), 1.5 * u);
    text(ctx, l, gx + i * p, ax + 34 * u, { font: `500 ${18 * u}px ${F.mono}`, color: rgba(WHITE, 0.8), align: 'center' });
  }
  text(ctx, '400 MS.', 500 * u, 1010 * u, { font: `400 ${150 * u}px ${F.wide}`, color: WHITE, align: 'center', ls: -2 * u });
  text(ctx, 'COLD START, MEASURED.', 500 * u, 1080 * u, { font: `600 ${26 * u}px ${F.mono}`, color: PHOSPHOR, align: 'center', ls: 8 * u });
  hair(ctx, [[60 * u, 1160 * u], [940 * u, 1160 * u]], rgba(WHITE, 0.5), 1.5 * u);
  text(ctx, '$ pt sandbox create -t pt-base', 60 * u, 1200 * u, { font: `500 ${20 * u}px ${F.mono}`, color: WHITE });
  text(ctx, 'FIG. 08 / BOOT', 940 * u, 1200 * u, { font: `500 ${18 * u}px ${F.mono}`, color: rgba(WHITE, 0.7), align: 'right', ls: 2 * u });
}

// ── 6. The Unit Cell notebook ─────────────────────────────────────────────

function notebookCover(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000;
  ctx.fillStyle = '#fafaf8'; ctx.fillRect(0, 0, W, H);
  const ink = '#151515';
  text(ctx, 'The', 500 * u, 190 * u, { font: `400 ${92 * u}px ${F.serif}`, color: ink, align: 'center' });
  text(ctx, 'Unit Cell', 500 * u, 290 * u, { font: `400 ${92 * u}px ${F.serif}`, color: ink, align: 'center' });
  text(ctx, 'A Field Notebook', 500 * u, 360 * u, { font: `italic 400 ${40 * u}px ${F.serif}`, color: ink, align: 'center' });
  isoCell(ctx, 500 * u, 640 * u, 250 * u, ink, 2.2 * u);
  text(ctx, 'a = 3.92 Å', 500 * u, 1030 * u, { font: `italic 400 ${30 * u}px ${F.serif}`, color: ink, align: 'center' });
  text(ctx, 'Platinum Press', 500 * u, 1290 * u, { font: `400 ${36 * u}px ${F.serif}`, color: ink, align: 'center' });
}

// ── 7. Plate Stickers ─────────────────────────────────────────────────────

function stickerSheet(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1200;
  ctx.fillStyle = '#f7f7f5'; ctx.fillRect(0, 0, W, H);
  text(ctx, 'PLATE STICKERS — SHEET 01', 80 * u, 92 * u, { font: `500 ${20 * u}px ${F.mono}`, color: '#222', ls: 3 * u });
  text(ctx, 'PLATINUM SUPPLY', 1120 * u, 92 * u, { font: `400 ${16 * u}px ${F.wide}`, color: '#222', align: 'right', ls: 2 * u });
  const gens: [GenId, number, string][] = [
    ['lattice', 78, VIOLET], ['contour', 4, PHOSPHOR], ['dither', 31, COBALT], ['streaks', 12, EMBER],
    ['circuit', 19, VIOLET], ['ridges', 3, BARE], ['globe', 6, PHOSPHOR], ['boot', 21, COBALT],
  ];
  const cell = (i: number) => [80 * u + (i % 3) * 360 * u, 150 * u + Math.floor(i / 3) * 360 * u] as const;
  const shadow = (x: number, y: number, s: number) => {
    ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = 14 * u; ctx.shadowOffsetY = 4 * u;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(x, y, s, s); ctx.restore();
  };
  gens.forEach(([g, seed, a], i) => {
    const [x, y] = cell(i);
    shadow(x, y, 320 * u);
    plate(ctx, g, x + 12 * u, y + 12 * u, 296 * u, 296 * u, seed, a);
    text(ctx, GENERATORS[g].fig, x + 24 * u, y + 290 * u, { font: `500 ${12 * u}px ${F.mono}`, color: rgba(WHITE, 0.85), ls: u });
  });
  // mark stickers in the last cell row
  const [x8, y8] = cell(8);
  shadow(x8, y8, 320 * u);
  ctx.fillStyle = INK; ctx.fillRect(x8 + 12 * u, y8 + 12 * u, 296 * u, 296 * u);
  mark(ctx, x8 + 100 * u, y8 + 100 * u, 120 * u, '#f4f4f7', INK);
  const [x9, y9] = cell(9);
  shadow(x9, y9, 320 * u);
  mark(ctx, x9 + 100 * u, y9 + 100 * u, 120 * u, INK, '#ffffff');
  const [x10, y10] = cell(10);
  shadow(x10, y10, 320 * u);
  ctx.fillStyle = '#63e85c'; ctx.fillRect(x10 + 12 * u, y10 + 12 * u, 296 * u, 296 * u);
  elementTile(ctx, x10 + 50 * u, y10 + 50 * u, 220 * u, '#0c0c0c', F);
  const [x11, y11] = cell(11);
  ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = 14 * u; ctx.shadowOffsetY = 4 * u;
  ctx.fillStyle = '#ffffff'; ctx.fillRect(x11, y11 + 110 * u, 320 * u, 100 * u); ctx.restore();
  ctx.fillStyle = INK; ctx.fillRect(x11 + 10 * u, y11 + 120 * u, 300 * u, 80 * u);
  mark(ctx, x11 + 32 * u, y11 + 148 * u, 24 * u, '#f4f4f7', INK);
  text(ctx, 'PLATINUM', x11 + 72 * u, y11 + 170 * u, { font: `400 ${21 * u}px ${F.wide}`, color: '#f4f4f7', ls: 3 * u });
}

// ── registry ──────────────────────────────────────────────────────────────

export type PrintKey =
  | 'hoodie-back' | 'hoodie-hood' | 'hoodie-sleeve' | 'stack-back' | 'lattice-back'
  | 'chest-mark' | 'cold-back' | 'notebook-cover' | 'sticker-sheet';

export const PRINTS: Record<PrintKey, { w: number; h: number; draw: (ctx: C, w: number, h: number, F: Fonts) => void }> = {
  'hoodie-back': { w: 1000, h: 1250, draw: hoodieBack },
  'hoodie-hood': { w: 700, h: 1200, draw: hoodieHood },
  'hoodie-sleeve': { w: 300, h: 1200, draw: (c, w, h) => hoodieSleeve(c, w, h) },
  'stack-back': { w: 1000, h: 1450, draw: stackBack },
  'lattice-back': { w: 1000, h: 1300, draw: latticeBack },
  'chest-mark': { w: 400, h: 200, draw: (c, w) => chestMark(c, w) },
  'cold-back': { w: 1000, h: 1250, draw: coldBack },
  'notebook-cover': { w: 1000, h: 1400, draw: notebookCover },
  'sticker-sheet': { w: 1200, h: 1600, draw: stickerSheet },
};

export function renderPrint(key: PrintKey, scale = 1) {
  const p = PRINTS[key];
  const c = document.createElement('canvas');
  c.width = Math.round(p.w * scale); c.height = Math.round(p.h * scale);
  const ctx = c.getContext('2d')!;
  p.draw(ctx, c.width, c.height, readFonts());
  return c;
}

const cache = new Map<PrintKey, Promise<string>>();

/** A preview-resolution data URL for a print, rendered once per page load. */
export function printUrl(key: PrintKey): Promise<string> {
  let hit = cache.get(key);
  if (!hit) {
    hit = document.fonts.ready.then(() => new Promise<string>((res) => {
      // yield so several prints don't all render inside one frame
      setTimeout(() => res(renderPrint(key, 1).toDataURL('image/png')), 0);
    }));
    cache.set(key, hit);
  }
  return hit;
}

export function downloadPrint(key: PrintKey, scale: number, name: string) {
  document.fonts.ready.then(() => {
    renderPrint(key, scale).toBlob((b) => {
      if (!b) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }, 'image/png');
  });
}
