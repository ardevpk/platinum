'use client';

// Small shared pieces of the brand book: the section head, the element
// specimen tile, and a framed plate with its FIG. caption.

import Plate from '../_kit/plate';
import { GENERATORS, type GenId } from '../_kit/gen';

export function Sect({ id, n, title, kicker, children }: { id: string; n: string; title: string; kicker?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="wrap" style={{ paddingTop: 96, scrollMarginTop: 56 }}>
      <div className="sect-head">
        <span className="n">{n}</span>
        <span className="label" style={{ color: 'var(--fg)' }}>{title}</span>
        {kicker && <span className="label label-dim" style={{ marginLeft: 'auto' }}>{kicker}</span>}
      </div>
      {children}
    </section>
  );
}

export function Lead({ title, soft, children }: { title: string; soft?: string; children?: React.ReactNode }) {
  return (
    <div style={{ display: 'grid', gap: 20, padding: '40px 0 36px', gridTemplateColumns: 'minmax(0,1fr)' }}>
      <h2 className="h-display" style={{ fontSize: 'clamp(30px, 4.2vw, 52px)', margin: 0, maxWidth: 980 }}>
        {title} {soft && <span className="soft">{soft}</span>}
      </h2>
      {children && <div className="lede">{children}</div>}
    </div>
  );
}

/** The periodic-table tile for platinum: the brand's specimen label. */
export function ElementTile({ size = 220, invert, accent }: { size?: number; invert?: boolean; accent?: string }) {
  const fg = invert ? '#0b0b0d' : '#f4f4f7';
  const bg = invert ? '#f4f4f7' : 'transparent';
  const u = size / 220;
  return (
    <div style={{ width: size, height: size * 1.12, border: `${Math.max(1, u)}px solid ${fg}`, background: bg, color: fg, padding: 14 * u, display: 'flex', flexDirection: 'column', fontFamily: 'var(--mono)', position: 'relative' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15 * u }}>
        <span>78</span><span style={{ color: accent ?? fg }}>■</span>
      </div>
      <div style={{ fontFamily: 'var(--wide)', fontSize: 74 * u, lineHeight: 1, marginTop: 'auto', letterSpacing: '0.02em' }}>Pt</div>
      <div style={{ fontSize: 13 * u, marginTop: 10 * u, letterSpacing: '0.08em', textTransform: 'uppercase' }}>Platinum</div>
      <div style={{ fontSize: 11 * u, marginTop: 4 * u, opacity: 0.6 }}>195.084 · FCC · 3.92 Å</div>
    </div>
  );
}

export function FigPlate({ gen, seed = 78, accent, h = 300, caption = true, animate = true, fig }: { gen: GenId; seed?: number; accent: string; h?: number | string; caption?: boolean; animate?: boolean; fig?: string }) {
  const g = GENERATORS[gen];
  return (
    <figure style={{ margin: 0 }}>
      <div className="plate" style={{ height: h }}>
        <span className="fig">{fig ?? g.fig}</span>
        <Plate gen={gen} seed={seed} accent={accent} animate={animate} />
      </div>
      {caption && (
        <figcaption style={{ display: 'flex', gap: 12, padding: '10px 12px', borderTop: '1px solid var(--hair)', fontSize: 12, color: 'var(--dim)' }}>
          <span className="mono" style={{ color: 'var(--fg)', textTransform: 'uppercase', fontSize: 11, letterSpacing: '0.06em' }}>{g.name}</span>
          <span>{g.caption}</span>
        </figcaption>
      )}
    </figure>
  );
}
