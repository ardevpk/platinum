// The Platinum mark, v2: the face-centred square. A platinum crystal is
// face-centred cubic: every face of its unit cell holds one atom at its
// centre. The mark is that face: the flat square, with its centre atom
// knocked out at 1/6 of the side. Below 16 px the knockout would be a
// sub-pixel smudge, so the mark falls back to the plain square.
//
// Everything draws in currentColor, exactly like the v1 PtLogo.

export type MarkVariant = 'face' | 'plain' | 'port' | 'shell';

export function markPath(v: MarkVariant) {
  switch (v) {
    case 'face': return 'M0 0H24V24H0Z M10 10V14H14V10Z';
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

/** PLATINUM in Michroma, with an optional Instrument Serif italic suffix. */
export function Wordmark({ size = 14, suffix, mark = true, gap }: { size?: number; suffix?: string; mark?: boolean; gap?: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: gap ?? size * 0.9, lineHeight: 1, whiteSpace: 'nowrap' }}>
      {mark && <PtMark size={Math.max(16, Math.round(size * 1.2))} />}
      <span style={{ fontFamily: 'var(--font-michroma), sans-serif', fontSize: size, letterSpacing: '0.16em', fontWeight: 400 }}>PLATINUM</span>
      {suffix && (
        <span style={{ fontFamily: 'var(--font-instrument), serif', fontStyle: 'italic', fontSize: size * 1.45, letterSpacing: '-0.01em', marginLeft: -size * 0.35, transform: `translateY(${size * 0.04}px)` }}>
          {suffix}
        </span>
      )}
    </span>
  );
}
