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
          <span className="pv-label">{p.views.find((v) => v.id === view)?.label}</span>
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
        <Link href="/brand/supply" className="pv-back">← Supply</Link>
        <h1 className="pv-name">{p.name}</h1>
        <div className="mono pv-price">{usd(p.price)}</div>
        <p className="pv-blurb">{p.blurb}</p>

        {p.line && (
          <div className="pv-row">
            <span className="pv-k">Line</span>
            <span className="mono" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 9, height: 9, background: p.line.light }} />{p.line.name}
            </span>
          </div>
        )}
        <div className="pv-row">
          <span className="pv-k">Colorway</span>
          <span className="mono" style={{ fontSize: 13 }}>{p.colorway}</span>
        </div>

        <div className="pv-row" style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 10 }}>
          <span className="pv-k" style={{ color: nudge && !size ? '#c2410c' : undefined }}>{nudge && !size ? 'Choose a size' : 'Size'}</span>
          <div className="pv-sizes">
            {p.sizes.map((s) => (
              <button key={s} className="pv-size" data-on={size === s ? 1 : 0} onClick={() => setSize(s)}>{s}</button>
            ))}
          </div>
        </div>

        <button className="pv-add" onClick={onAdd}>Add to cart</button>

        <div className="pv-desc">
          {p.description.map((d) => <p key={d}>{d}</p>)}
        </div>

        <dl className="pv-specs">
          {p.specs.map(([k, v]) => (
            <div key={k}><dt className="pv-k">{k}</dt><dd>{v}</dd></div>
          ))}
        </dl>

        <button className="pv-dl" onClick={() => downloadPrint(p.printFile.key, p.printFile.scale, `platinum-${p.slug}-print.png`)}>
          Download print file ↓
        </button>
        <div className="pv-note">{p.printFile.label}</div>
        {p.credit && <p className="pv-note" style={{ marginTop: 18 }}>{p.credit}.</p>}
      </div>
      <style>{PV_CSS}</style>
    </main>
  );
}

const PV_CSS = `
.bb .pv { display: grid; grid-template-columns: 1fr; gap: 28px; max-width: 1360px; margin: 0 auto; padding: 8px clamp(16px, 4vw, 56px) 0; }
@media (min-width: 1100px) { .bb .pv { grid-template-columns: minmax(0, 1.25fr) minmax(320px, 1fr); gap: 64px; padding-top: 24px; } }
.bb .pv-stage { position: relative; aspect-ratio: 1 / 1; background: #e2e2df; overflow: hidden; }
.bb .pv-label { position: absolute; left: 14px; bottom: 14px; z-index: 2; padding: 4px 8px; background: rgba(247,247,245,.88); color: #1a1a1a; font: 400 11px var(--mono); letter-spacing: .04em; }
.bb .pv-thumbs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 10px; }
.bb .pv-thumb { position: relative; aspect-ratio: 1 / 1; background: #e2e2df; border: 1px solid transparent; cursor: pointer; overflow: hidden; padding: 0; transition: border-color .15s; }
.bb .pv-thumb:hover { border-color: var(--hair-2); }
.bb .pv-thumb[data-on='1'] { border-color: #1a1a1a; }
.bb .pv-info { align-self: start; }
@media (min-width: 1100px) { .bb .pv-info { position: sticky; top: 24px; } }
.bb .pv-back { font: 400 12px var(--mono); color: var(--mute); }
.bb .pv-back:hover { color: var(--fg); }
.bb .pv-name { font: 400 clamp(26px, 2.4vw, 34px)/1.1 var(--display); letter-spacing: -0.03em; color: #111; margin: 22px 0 10px; }
.bb .pv-price { font: 400 15px var(--mono); color: var(--dim); }
.bb .pv-blurb { font: 400 18px/1.45 var(--sans); letter-spacing: -0.01em; margin: 20px 0 26px; color: var(--dim); }
.bb .pv-k { font: 400 11px var(--mono); letter-spacing: .06em; text-transform: uppercase; color: var(--mute); }
.bb .pv-row { display: flex; justify-content: space-between; align-items: center; padding: 14px 0; border-top: 1px solid var(--hair); }
.bb .pv-sizes { display: flex; flex-wrap: wrap; gap: 6px; }
.bb .pv-size { min-width: 52px; height: 38px; padding: 0 12px; background: transparent; border: 1px solid var(--hair-2); font: 400 12px var(--mono); color: var(--fg); cursor: pointer; transition: border-color .15s; }
.bb .pv-size:hover { border-color: #1a1a1a; }
.bb .pv-size[data-on='1'] { background: #0d0d0e; color: #f7f7f5; border-color: #0d0d0e; }
.bb .pv-add { width: 100%; height: 50px; margin-top: 18px; border: 0; background: #0d0d0e; color: #f7f7f5; font: 400 13px var(--mono); letter-spacing: .04em; cursor: pointer; transition: background .15s; }
.bb .pv-add:hover { background: #2a2a2e; }
.bb .pv-desc { margin-top: 32px; font: 400 15px/1.65 var(--sans); color: var(--fg); }
.bb .pv-desc p { margin: 0; }
.bb .pv-desc p + p { margin-top: 12px; }
.bb .pv-specs { margin: 28px 0 0; border-top: 1px solid var(--hair); }
.bb .pv-specs > div { display: grid; grid-template-columns: 110px 1fr; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--hair); }
.bb .pv-specs dd { margin: 0; font: 400 13px/1.5 var(--sans); color: var(--fg); }
.bb .pv-dl { margin-top: 24px; height: 38px; padding: 0 14px; background: transparent; border: 1px solid var(--hair-2); font: 400 12px var(--mono); color: var(--fg); cursor: pointer; }
.bb .pv-dl:hover { border-color: #1a1a1a; }
.bb .pv-note { margin: 8px 0 0; font: 400 12px/1.5 var(--sans); color: var(--mute); }
`;
