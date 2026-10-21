// Regenerates apps/web/public/brand/v2/* — the v2 Platinum mark (the
// face-centred square), the Michroma wordmark and the app icon — from the
// geometry app/brand/_kit/mark.tsx draws, then the zip /brand offers.
//
//   npm i --no-save opentype.js@1.3.4   # once
//   node scripts/build-brand-assets-v2.mjs <Michroma-Regular.ttf> public/brand/v2
//
// Needs rsvg-convert (brew install librsvg) and zip. Michroma is OFL
// (https://github.com/googlefonts/Michroma-font); it is NOT committed.
//
// Geometry, in units of the mark side M:
//   mark      = M×M square, centre knockout M/6 × M/6
//   wordmark  = mark + gap 0.75M + PLATINUM at font size M/1.2, tracking
//               0.16em, cap height centred on the mark
//   app icon  = the mark at 14/24 of the tile, centred
import opentype from 'opentype.js';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const [fontPath, out] = [process.argv[2], process.argv[3]];
const font = opentype.loadSync(fontPath);
const INK = '#0b0b0d', PAPER = '#f4f4f7';
mkdirSync(out, { recursive: true });
const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>\n`;
const markD = (x, y, m) => {
  const k = m / 6, c = (m - k) / 2;
  return `M${x} ${y}H${x + m}V${y + m}H${x}Z M${x + c} ${y + c}V${y + c + k}H${x + c + k}V${y + c}Z`;
};
const path = (d, fill) => `<path d="${d}" fill="${fill}" fill-rule="evenodd"/>`;

for (const [name, fill] of [['black', INK], ['white', PAPER]]) {
  writeFileSync(`${out}/platinum-mark-${name}.svg`, svg(24, 24, path(markD(0, 0, 24), fill)));
}
for (const [name, tile, fill] of [['dark', INK, PAPER], ['light', PAPER, INK]]) {
  writeFileSync(`${out}/platinum-app-icon-${name}.svg`,
    svg(240, 240, `<rect width="240" height="240" fill="${tile}"/>${path(markD(50, 50, 140), fill)}`));
}

const M = 48, F = M / 1.2, TRACK = 0.16 * F, TEXT = 'PLATINUM';
const scale = F / font.unitsPerEm;
const capH = (font.tables.os2.sCapHeight || font.unitsPerEm * 0.7) * scale;
const baseline = M / 2 + capH / 2;
let x = M + 0.75 * M, d = '';
for (let i = 0; i < TEXT.length; i++) {
  const glyph = font.charToGlyph(TEXT[i]);
  d += glyph.getPath(x, baseline, F).toPathData(2);
  x += glyph.advanceWidth * scale + (i < TEXT.length - 1 ? TRACK : 0);
}
const W = Math.ceil(x);
for (const [name, fill] of [['black', INK], ['white', PAPER]]) {
  writeFileSync(`${out}/platinum-wordmark-${name}.svg`, svg(W, M, path(markD(0, 0, M), fill) + `<path d="${d}" fill="${fill}"/>`));
}

const png = (src, dst, w) => execFileSync('rsvg-convert', ['-w', String(w), '-o', `${out}/${dst}`, `${out}/${src}`]);
for (const n of ['black', 'white']) png(`platinum-mark-${n}.svg`, `platinum-mark-${n}-1024.png`, 1024);
for (const n of ['dark', 'light']) png(`platinum-app-icon-${n}.svg`, `platinum-app-icon-${n}-1024.png`, 1024);
for (const n of ['black', 'white']) png(`platinum-wordmark-${n}.svg`, `platinum-wordmark-${n}-2400.png`, 2400);

rmSync(`${out}/platinum-brand-v2.zip`, { force: true });
execFileSync('sh', ['-c', 'zip -q -X platinum-brand-v2.zip platinum-*.svg platinum-*.png'], { cwd: out });
console.log(`wordmark ${W}×${M}`);
