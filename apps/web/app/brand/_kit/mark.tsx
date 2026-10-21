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

import { CAP, MARK_GAP, STROKE, layoutWord, markPathAt } from './wordmark-geometry.mjs';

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

const WORD = layoutWord('PLATINUM');

/** The drawn PLATINUM letters alone, `size` px tall (cap height). */
export function Letters({ size = 14, stroke = STROKE }: { size?: number; stroke?: number }) {
  return (
    <svg height={size} viewBox={`0 0 ${WORD.width} ${CAP}`} aria-label="Platinum" role="img"
      style={{ display: 'block', width: (size * WORD.width) / CAP, overflow: 'hidden', flexShrink: 0 }}>
      <g fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="butt" strokeLinejoin="miter" strokeMiterlimit={10}>
        {WORD.strokes.map((s, i) => <path key={i} transform={`translate(${s.x} 0)`} d={s.d} />)}
      </g>
      {WORD.rects.map(([x, y, w, h], i) => <rect key={i} x={x} y={y} width={w} height={h} fill="currentColor" />)}
    </svg>
  );
}

/** Mark + PLATINUM, cap height `size` px, with an optional Doto suffix. */
export function Wordmark({ size = 14, suffix, mark = true }: { size?: number; suffix?: string; mark?: boolean }) {
  // below 16 px the mark falls back to the plain square, so let it run a
  // touch larger than the letters there: the atom stays visible in headers
  const m = Math.max(size, 16);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: (size * MARK_GAP) / CAP, lineHeight: 1, whiteSpace: 'nowrap' }}>
      {mark && <PtMark size={m} />}
      <Letters size={size} />
      {suffix && (
        <span style={{ fontFamily: 'var(--font-doto), monospace', fontWeight: 700, fontSize: size * 1.5, letterSpacing: '0.02em', lineHeight: 1, marginLeft: size * 0.15, textTransform: 'lowercase', fontVariationSettings: '"ROND" 100' }}>
          {suffix}
        </span>
      )}
    </span>
  );
}
