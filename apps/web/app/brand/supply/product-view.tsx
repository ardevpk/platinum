'use client';

import { useState } from 'react';
import Link from 'next/link';
import { bySlug, usd } from './products';
import { ProductImage } from './mockups';
import { downloadPrint } from './prints';
import { useCart } from './store';

export default function ProductView({ slug }: { slug: string }) {
  const p = bySlug(slug)!;
  const { add } = useCart();
  const [view, setView] = useState<string>(p.views[0].id);
  const [size, setSize] = useState<string | null>(p.sizes.length === 1 ? p.sizes[0] : null);
  const [nudge, setNudge] = useState(false);

  const onAdd = () => {
    if (!size) { setNudge(true); return; }
    add(p.slug, size);
  };

  return (
    <main className="pv">
      <div className="pv-gallery">
        <div className="pv-stage">
          <ProductImage slug={p.slug} viewId={view} priority />
          <span className="pv-label meta">{p.views.find((v) => v.id === view)?.label}</span>
        </div>
        <div className="pv-thumbs">
          {p.views.map((v) => (
            <button key={v.id} className="pv-thumb" data-on={v.id === view ? 1 : 0} onClick={() => setView(v.id)} aria-label={v.label}>
              <ProductImage slug={p.slug} viewId={v.id} />
            </button>
          ))}
        </div>
      </div>

      <div className="pv-info">
        <Link href="/brand/supply" className="hud pv-back">← Drop 002</Link>
        <h1 className="pv-name">{p.name}</h1>
        <div className="mono pv-price">{usd(p.price)}</div>
        <p className="pv-blurb">{p.blurb}</p>

        {p.line && (
          <div className="pv-row">
            <span className="meta">Line</span>
            <span className="mono" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 9, height: 9, background: p.line.light }} />{p.line.name}
            </span>
          </div>
        )}
        <div className="pv-row">
          <span className="meta">Colorway</span>
          <span className="mono" style={{ fontSize: 13 }}>{p.colorway}</span>
        </div>

        <div className="pv-row" style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 10 }}>
          <span className="meta" style={{ color: nudge && !size ? '#c2410c' : undefined }}>{nudge && !size ? 'Choose a size' : 'Size'}</span>
          <div className="pv-sizes">
            {p.sizes.map((s) => (
              <button key={s} className="pv-size" data-on={size === s ? 1 : 0} onClick={() => setSize(s)}>{s}</button>
            ))}
          </div>
        </div>

        <button className="btn btn-solid pv-add" onClick={onAdd}>Add to cart</button>

        <div className="pv-desc">
          {p.description.map((d) => <p key={d}>{d}</p>)}
        </div>

        <dl className="pv-specs">
          {p.specs.map(([k, v]) => (
            <div key={k}><dt className="meta">{k}</dt><dd>{v}</dd></div>
          ))}
        </dl>

        <button className="btn btn-line pv-dl" onClick={() => downloadPrint(p.printFile.key, p.printFile.scale, `platinum-${p.slug}-print.png`)}>
          Download print file <span className="chev">↓</span>
        </button>
        <div className="meta" style={{ marginTop: 6, textTransform: 'none', letterSpacing: 0 }}>{p.printFile.label}</div>
        {p.credit && <p className="meta" style={{ marginTop: 18, textTransform: 'none', letterSpacing: 0, color: 'var(--mute)' }}>{p.credit}.</p>}
      </div>
      <style>{PV_CSS}</style>
    </main>
  );
}

const PV_CSS = `
.bb .pv { display: grid; grid-template-columns: 1fr; gap: 28px; padding: 24px 24px 80px; }
@media (min-width: 1280px) { .bb .pv { grid-template-columns: minmax(0, 1.3fr) minmax(300px, 1fr); gap: 40px; padding: 24px 32px 120px; } }
.bb .pv-stage { position: relative; aspect-ratio: 1 / 1; background: #dededb; overflow: hidden; }
.bb .pv-label { position: absolute; left: 12px; bottom: 12px; z-index: 2; padding: 4px 7px; background: rgba(11,11,13,.82); color: var(--paper); }
.bb .pv-thumbs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 10px; }
.bb .pv-thumb { position: relative; aspect-ratio: 1 / 1; background: #dededb; border: 1px solid transparent; cursor: pointer; overflow: hidden; padding: 0; }
.bb .pv-thumb[data-on='1'] { border-color: var(--paper); }
.bb .pv-info { align-self: start; }
@media (min-width: 1280px) { .bb .pv-info { position: sticky; top: 80px; } }
.bb .pv-back { color: var(--mute); }
.bb .pv-back:hover { color: var(--paper); }
.bb .pv-name { font: 400 clamp(26px, 2.4vw, 34px)/1.1 var(--display); letter-spacing: -0.035em; color: var(--paper); margin: 22px 0 8px; }
.bb .pv-price { font-size: 15px; color: var(--dim); font-family: var(--mono); }
.bb .pv-blurb { font-family: var(--sans); font-size: 18px; line-height: 1.45; letter-spacing: -0.01em; margin: 20px 0 26px; color: var(--dim); }
.bb .pv-row { display: flex; justify-content: space-between; align-items: center; padding: 14px 0; border-top: 1px solid var(--hair); }
.bb .pv-sizes { display: flex; flex-wrap: wrap; gap: 6px; }
.bb .pv-size { min-width: 52px; height: 36px; padding: 0 12px; background: transparent; border: 1px solid var(--hair-2); font: 400 12px var(--mono); color: var(--fg); cursor: pointer; }
.bb .pv-size:hover { border-color: var(--paper); }
.bb .pv-size[data-on='1'] { background: var(--paper); color: var(--ink); border-color: var(--paper); }
.bb .pv-add { width: 100%; height: 48px; justify-content: center; margin-top: 18px; font-size: 13px; }
.bb .pv-desc { margin-top: 32px; font-size: 14.5px; line-height: 1.65; color: var(--fg); }
.bb .pv-desc p + p { margin-top: 12px; }
.bb .pv-specs { margin-top: 28px; border-top: 1px solid var(--hair); }
.bb .pv-specs > div { display: grid; grid-template-columns: 110px 1fr; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--hair); }
.bb .pv-specs dd { margin: 0; font-size: 13px; line-height: 1.5; color: var(--fg); }
.bb .pv-dl { margin-top: 24px; height: 36px; }
`;
