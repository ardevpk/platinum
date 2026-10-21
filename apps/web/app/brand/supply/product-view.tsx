'use client';

import { useState } from 'react';
import Link from 'next/link';
import { bySlug, usd, type ViewId } from './products';
import { ProductImage } from './mockups';
import { downloadPrint } from './prints';
import { useCart } from './store';

export default function ProductView({ slug }: { slug: string }) {
  const p = bySlug(slug)!;
  const { add } = useCart();
  const [view, setView] = useState<ViewId>(p.views[0].id);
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
          <ProductImage p={p} view={view} />
          <span className="pv-label meta">{p.views.find((v) => v.id === view)?.label}</span>
        </div>
        <div className="pv-thumbs">
          {p.views.map((v) => (
            <button key={v.id} className="pv-thumb" data-on={v.id === view ? 1 : 0} onClick={() => setView(v.id)} aria-label={v.label}>
              <ProductImage p={p} view={v.id} />
            </button>
          ))}
        </div>
      </div>

      <div className="pv-info">
        <Link href="/brand/supply" className="meta pv-back">← Back to Supply</Link>
        <h1 className="mono pv-name">{p.name}</h1>
        <div className="mono pv-price">{usd(p.price)}</div>
        <p className="pv-blurb">{p.blurb}</p>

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
          <div><dt className="meta">Figures</dt><dd>{p.figs.map((f) => <span key={f} style={{ display: 'block' }}>{f}</span>)}</dd></div>
        </dl>

        <button className="btn btn-line pv-dl" onClick={() => downloadPrint(p.printFile.key, p.printFile.scale, `platinum-${p.slug}-print.png`)}>
          Download print file <span className="chev">↓</span>
        </button>
        <div className="meta" style={{ marginTop: 6, textTransform: 'none', letterSpacing: 0 }}>{p.printFile.label}</div>
      </div>
      <style>{PV_CSS}</style>
    </main>
  );
}

const PV_CSS = `
.bb-paper .pv { display: grid; grid-template-columns: 1fr; gap: 28px; max-width: 1440px; margin: 0 auto; padding: 8px 16px 80px; }
@media (min-width: 960px) { .bb-paper .pv { grid-template-columns: minmax(0, 1.55fr) minmax(320px, 1fr); gap: 56px; padding: 16px 60px 120px; } }
.bb-paper .pv-stage { position: relative; aspect-ratio: 1 / 1; background: #f1f1ef; overflow: hidden; }
.bb-paper .pv-label { position: absolute; left: 14px; bottom: 12px; z-index: 2; color: #8a8a85; }
.bb-paper .pv-thumbs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 10px; }
.bb-paper .pv-thumb { position: relative; aspect-ratio: 1 / 1; background: #f1f1ef; border: 1px solid transparent; cursor: pointer; overflow: hidden; padding: 0; }
.bb-paper .pv-thumb[data-on='1'] { border-color: #141414; }
.bb-paper .pv-info { align-self: start; }
@media (min-width: 960px) { .bb-paper .pv-info { position: sticky; top: 104px; } }
.bb-paper .pv-back { color: #8a8a85; }
.bb-paper .pv-back:hover { color: #141414; }
.bb-paper .pv-name { font-size: 22px; font-weight: 400; letter-spacing: 0.01em; margin: 22px 0 6px; line-height: 1.25; }
.bb-paper .pv-price { font-size: 15px; color: #55554f; }
.bb-paper .pv-blurb { font-family: var(--serif); font-style: italic; font-size: 22px; line-height: 1.3; margin: 22px 0 26px; color: #141414; }
.bb-paper .pv-row { display: flex; justify-content: space-between; align-items: center; padding: 14px 0; border-top: 1px solid var(--hair); }
.bb-paper .pv-sizes { display: flex; flex-wrap: wrap; gap: 6px; }
.bb-paper .pv-size { min-width: 52px; height: 36px; padding: 0 12px; background: transparent; border: 1px solid var(--hair-2); font: 400 12px var(--mono); color: #141414; cursor: pointer; }
.bb-paper .pv-size:hover { border-color: #141414; }
.bb-paper .pv-size[data-on='1'] { background: #141414; color: #fbfbfa; border-color: #141414; }
.bb-paper .pv-add { width: 100%; height: 48px; justify-content: center; margin-top: 18px; font-size: 13px; }
.bb-paper .pv-desc { margin-top: 32px; font-size: 14.5px; line-height: 1.65; color: #33332f; }
.bb-paper .pv-desc p + p { margin-top: 12px; }
.bb-paper .pv-specs { margin-top: 28px; border-top: 1px solid var(--hair); }
.bb-paper .pv-specs > div { display: grid; grid-template-columns: 110px 1fr; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--hair); }
.bb-paper .pv-specs dd { margin: 0; font-size: 13px; line-height: 1.5; color: #33332f; }
.bb-paper .pv-dl { margin-top: 24px; height: 36px; }
`;
