// The PLATINUM wordmark, drawn — not typeset. One geometry shared by the
// React component (_kit/mark.tsx) and the asset build
// (scripts/build-brand-assets-v2.mjs), so the live logo and the downloads
// can never disagree.
//
// Construction, on a cap height of 100 units:
//   • monoline stroke, 10 u, butt caps, mitre joins; every letter is clipped
//     to the 0–100 cap box, so diagonals end flat on the baseline and cap line
//   • wide proportions; bowls and the U turn on a 25 u radius
//   • the A has no crossbar: the mark's centre atom (11 u square) sits in its
//     counter instead, the one place the logo repeats the mark
//   • letters are spaced 30 u apart; the mark is a 100 u square, 60 u away

export const CAP = 100;
export const STROKE = 10;
export const GAP = 30;
export const MARK_GAP = 60;

// [width, centreline path at x = 0, extra filled rects]
const GLYPHS = {
  P: [78, 'M5 112V5H48A25 25 0 0 1 48 55H5'],
  L: [66, 'M5 -12V95H66'],
  A: [92, 'M0 114L46 -12L92 114', [[40, 56, 12, 12]]],
  T: [80, 'M0 5H80M40 5V112'],
  I: [10, 'M5 -12V112'],
  N: [88, 'M5 112V5L83 95V-12'],
  U: [84, 'M5 -12V70A25 25 0 0 0 30 95H54A25 25 0 0 0 79 70V-12'],
  M: [104, 'M5 112V5L52 82L99 5V112'],
};

/** Stroke paths (with translate offsets) and filled rects for a word. */
export function layoutWord(word = 'PLATINUM', x0 = 0) {
  const strokes = [], rects = [];
  let x = x0;
  for (const ch of word) {
    const [w, d, extra] = GLYPHS[ch];
    strokes.push({ x, d });
    for (const [rx, ry, rw, rh] of extra ?? []) rects.push([x + rx, ry, rw, rh]);
    x += w + GAP;
  }
  return { strokes, rects, width: x - GAP };
}

/** Face-centred mark path (evenodd) at (x, y), side m. */
export function markPathAt(x, y, m) {
  const k = m / 6, c = (m - k) / 2;
  return `M${x} ${y}H${x + m}V${y + m}H${x}Z M${x + c} ${y + c}V${y + c + k}H${x + c + k}V${y + c}Z`;
}

/** A standalone SVG string: the lockup (mark + word) or the word alone. */
export function wordmarkSvg({ fill = '#0b0b0d', mark = true } = {}) {
  const off = mark ? CAP + MARK_GAP : 0;
  const { strokes, rects, width } = layoutWord('PLATINUM', off);
  const W = off + width;
  const body = [
    mark ? `<path d="${markPathAt(0, 0, CAP)}" fill="${fill}" fill-rule="evenodd"/>` : '',
    `<g fill="none" stroke="${fill}" stroke-width="${STROKE}" stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="10">`,
    ...strokes.map((s) => `<path transform="translate(${s.x} 0)" d="${s.d}"/>`),
    '</g>',
    ...rects.map(([x, y, w, h]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`),
  ].join('');
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${CAP}" viewBox="0 0 ${W} ${CAP}" overflow="hidden">${body}</svg>\n`, width: W };
}
