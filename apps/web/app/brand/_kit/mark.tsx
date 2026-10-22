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
import { SYNC_CAP, SYNC_PATH, SYNC_WIDTH } from './syncopate-wordmark.mjs';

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

/**
 * The logo's wordmark faces. Syncopate is the logo (chosen 2026-10-22): its
 * letters are outlined geometry (syncopate-wordmark.mjs), not live text, so
 * the caps sit exactly on the mark's centre at every size. The others remain
 * for reference only.
 */
export const FACES = {
  syncopate: { name: 'Syncopate', css: '', track: '0', scale: 1 },
  drawn: { name: 'Drawn', css: '', track: '0', scale: 1 },
  unbounded: { name: 'Unbounded', css: 'var(--font-unbounded)', track: '0.12em', scale: 1.36 },
  michroma: { name: 'Michroma', css: 'var(--font-michroma)', track: '0.18em', scale: 1.38 },
} as const;
export type Face = keyof typeof FACES;

/** Lockup proportions, in cap heights: mark side and the gap after it. */
export const LOCKUP = { mark: 1.45, gap: 0.95 };

/** PLATINUM in outlined Syncopate, `size` px cap height; the box is exactly the caps. */
export function SyncopateLetters({ size = 14 }: { size?: number }) {
  return (
    <svg height={size} width={(size * SYNC_WIDTH) / SYNC_CAP} viewBox={`0 0 ${SYNC_WIDTH} ${SYNC_CAP}`} aria-label="Platinum" role="img"
      style={{ display: 'block', overflow: 'visible', flexShrink: 0 }}>
      <path d={SYNC_PATH} fill="currentColor" />
    </svg>
  );
}

/** Mark + PLATINUM, cap height `size` px, with an optional Doto suffix. */
export function Wordmark({ size = 14, suffix, mark = true, cut = 'drawn', face = 'syncopate' }: { size?: number; suffix?: string; mark?: boolean; cut?: Cut; face?: Face }) {
  // The mark is LOCKUP.mark cap heights tall and the letters' box is exactly
  // the cap height, so flex centring puts the caps on the mark's centre line.
  // Below 16 px the mark would lose its atom; it never goes smaller here.
  const m = Math.max(16, Math.round(size * LOCKUP.mark));
  const drawnGap = (size * MARK_GAP) / CAP;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: face === 'syncopate' ? size * LOCKUP.gap : drawnGap, lineHeight: 1, whiteSpace: 'nowrap' }}>
      {mark && <PtMark size={face === 'syncopate' ? m : Math.max(size, 16)} />}
      {face === 'syncopate'
        ? <SyncopateLetters size={size} />
        : face === 'drawn'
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
