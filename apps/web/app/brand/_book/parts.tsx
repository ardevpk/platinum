'use client';

// Small shared pieces of the brand book: the section head, the lead, the
// element tile, and a framed plate with its SCALE readout.

import Plate from '../_kit/plate';
import { GENERATORS, type GenId } from '../_kit/gen';

export function Sect({ id, n, title, kicker, children }: { id: string; n: string; title: string; kicker?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="wrap" style={{ paddingTop: 104, scrollMarginTop: 56 }}>
      <div className="sect-head">
        <span className="n">{n}</span>
        <span className="hud" style={{ color: 'var(--fg)' }}>{title}</span>
        {kicker && <span className="hud" style={{ marginLeft: 'auto', color: 'var(--mute)' }}>{kicker}</span>}
      </div>
      {children}
    </section>
  );
}

export function Lead({ title, soft, children }: { title: string; soft?: string; children?: React.ReactNode }) {
  return (
    <div style={{ display: 'grid', gap: 18, padding: '40px 0 36px' }}>
      <h2 className="h-mono" style={{ fontSize: 'clamp(26px, 3.4vw, 42px)', margin: 0, maxWidth: 1000 }}>
        {title} {soft && <span style={{ color: 'var(--mute)' }}>{soft}</span>}
      </h2>
      {children && <div className="lede">{children}</div>}
    </div>
  );
}

/** The periodic-table tile for platinum, numerals in Doto. */
export function ElementTile({ size = 220, accent }: { size?: number; accent?: string }) {
  const u = size / 220;
  return (
    <div style={{ width: size, height: size * 1.12, border: '1px solid var(--paper)', color: 'var(--paper)', padding: 14 * u, display: 'flex', flexDirection: 'column', fontFamily: 'var(--mono)', background: 'rgba(11,11,13,.6)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 * u }}>
        <span className="doto" style={{ fontSize: 22 * u }}>78</span><span style={{ color: accent }}>■</span>
      </div>
      <div className="doto" style={{ fontSize: 92 * u, lineHeight: 1, marginTop: 'auto' }}>Pt</div>
      <div style={{ fontSize: 12 * u, marginTop: 10 * u, letterSpacing: '0.16em', textTransform: 'uppercase' }}>Platinum</div>
      <div style={{ fontSize: 11 * u, marginTop: 4 * u, opacity: 0.6 }}>195.084 · FCC · 3.92 Å</div>
    </div>
  );
}

export function FigPlate({ gen, seed = 78, accent, h = 300, caption = true, animate = true }: { gen: GenId; seed?: number; accent: string; h?: number | string; caption?: boolean; animate?: boolean }) {
  const g = GENERATORS[gen];
  return (
    <figure style={{ margin: 0 }}>
      <div className="plate" style={{ height: h }}>
        <span className="hud" style={{ position: 'absolute', top: 12, right: 14, zIndex: 2, textAlign: 'right', lineHeight: 1.5 }}>
          Scale<br /><span className="doto" style={{ fontSize: 20, color: 'var(--paper)' }}>{g.scale}</span>
        </span>
        <Plate gen={gen} seed={seed} accent={accent} animate={animate} />
      </div>
      {caption && (
        <figcaption style={{ display: 'flex', gap: 12, padding: '10px 12px', borderTop: '1px solid var(--hair)', fontSize: 12, color: 'var(--dim)' }}>
          <span className="mono" style={{ color: 'var(--fg)', textTransform: 'uppercase', fontSize: 11, letterSpacing: '0.1em', whiteSpace: 'nowrap' }}>{g.name}</span>
          <span>{g.caption}</span>
        </figcaption>
      )}
    </figure>
  );
}
