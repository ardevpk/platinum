// The Platinum mark and wordmark, v2.
//
// Mark: the face-centred square. A platinum crystal is face-centred cubic:
// every face of its unit cell holds one atom at its centre. The mark is that
// face: the flat square with its centre atom knocked out at 1/6 of the side.
// Below 16 px the knockout would blur, so the mark draws as the plain square.
//
// Wordmark: drawn, not typeset (geometry in wordmark-geometry.mjs). A light
// wide monoline whose A carries the mark's atom instead of a crossbar.
// Suffixes (Sandboxes, Volumes, …) are set in Doto, the readout face.
//
// Everything draws in currentColor, exactly like the v1 PtLogo.

import { CAP, CUTS, MARK_GAP, layoutWord, markPathAt } from './wordmark-geometry.mjs';

export type Cut = keyof typeof CUTS;

export type MarkVariant = 'face' | 'plain' | 'port' | 'shell';

export function markPath(v: MarkVariant) {
  switch (v) {
    case 'face': return markPathAt(0, 0, 24);
    case 'port': return 'M0 0H24V18H18V24H0Z';
    case 'shell': return 'M0 0H24V24H0Z M2 2V22H22V2Z M6 6H18V18H6Z';
    default: return 'M0 0H24V24H0Z';
  }
}

export function PtMark({ size = 24, variant = 'face', style }: { size?: number; variant?: MarkVariant; style?: React.CSSProperties }) {
  const v = size < 16 && variant === 'face' ? 'plain' : variant;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden style={{ display: 'block', flexShrink: 0, ...style }}>
      <path d={markPath(v)} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}

/** The drawn PLATINUM letters alone, `size` px tall (cap height), in one of the cuts. */
export function Letters({ size = 14, cut = 'drawn', stroke }: { size?: number; cut?: Cut; stroke?: number }) {
  const { join } = CUTS[cut];
  const sw = stroke ?? CUTS[cut].stroke;
  const word = layoutWord('PLATINUM', 0, cut);
  return (
    <svg height={size} viewBox={`0 0 ${word.width} ${CAP}`} aria-label="Platinum" role="img"
      style={{ display: 'block', width: (size * word.width) / CAP, overflow: 'hidden', flexShrink: 0 }}>
      <g fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="butt" strokeLinejoin={join as 'miter' | 'round'} strokeMiterlimit={10}>
        {word.strokes.map((s, i) => <path key={i} transform={`translate(${s.x} 0)`} d={s.d} />)}
      </g>
      {word.rects.map(([x, y, w, h], i) => <rect key={i} x={x} y={y} width={w} height={h} fill="currentColor" />)}
    </svg>
  );
}

/** Typeset alternatives to the drawn letters, under review (2026-10-22). */
export const FACES = {
  drawn: { name: 'Drawn', css: '', track: '0', scale: 1 },
  syncopate: { name: 'Syncopate', css: 'var(--font-syncopate)', track: '0.18em', scale: 1.42 },
  unbounded: { name: 'Unbounded', css: 'var(--font-unbounded)', track: '0.12em', scale: 1.36 },
  michroma: { name: 'Michroma', css: 'var(--font-michroma)', track: '0.18em', scale: 1.38 },
} as const;
export type Face = keyof typeof FACES;

/** Mark + PLATINUM, cap height `size` px, with an optional Doto suffix. */
export function Wordmark({ size = 14, suffix, mark = true, cut = 'drawn', face = 'drawn' }: { size?: number; suffix?: string; mark?: boolean; cut?: Cut; face?: Face }) {
  // below 16 px the mark falls back to the plain square, so let it run a
  // touch larger than the letters there: the atom stays visible in headers
  const m = Math.max(size, 16);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: (size * MARK_GAP) / CAP, lineHeight: 1, whiteSpace: 'nowrap' }}>
      {mark && <PtMark size={m} />}
      {face === 'drawn'
        ? <Letters size={size} cut={cut} />
        : <span style={{ fontFamily: FACES[face].css, fontSize: size * FACES[face].scale, letterSpacing: FACES[face].track, lineHeight: 1, fontWeight: face === 'unbounded' ? 300 : 400 }}>PLATINUM</span>}
      {suffix && (
        <span style={{ fontFamily: 'var(--font-doto), monospace', fontWeight: 700, fontSize: size * 1.5, letterSpacing: '0.02em', lineHeight: 1, marginLeft: size * 0.15, textTransform: 'lowercase', fontVariationSettings: '"ROND" 100' }}>
          {suffix}
        </span>
      )}
    </span>
  );
}
