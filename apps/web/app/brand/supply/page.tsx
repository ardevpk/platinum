import Link from 'next/link';
import { PRODUCTS, usd } from './products';
import { ProductImage } from './mockups';

const [FEATURE, ...REST] = PRODUCTS;

export default function SupplyPage() {
  const tileOf = (p: (typeof PRODUCTS)[number]) => p.tile ?? p.views[0].id;
  return (
    <main>
      <section className="sp-intro">
        <div className="hud">Drop 002 · Sandbox Program</div>
        <h1 className="h-mono" style={{ fontSize: 'clamp(30px, 3.6vw, 46px)', margin: '14px 0 12px', maxWidth: 760 }}>
          Every agent gets its own computer. <span style={{ color: 'var(--mute)' }}>Every crew gets the shirt.</span>
        </h1>
        <p className="lede" style={{ margin: 0 }}>Garments and objects from the Sandbox Program: the homepage as a grid, the compute unit, the launch, the scale, the swarm. Printed and stitched from art drawn in code.</p>
      </section>

      <Link href={`/brand/supply/${FEATURE.slug}`} className="sp-feature">
        <div className="sp-feature-img">
          <ProductImage slug={FEATURE.slug} viewId={tileOf(FEATURE)} priority />
          <span className="sp-badge">New · Obj. 01</span>
        </div>
        <div className="sp-feature-copy">
          <div className="hud">Featured</div>
          <div className="sp-feature-name">{FEATURE.name}</div>
          <p className="sp-feature-blurb">{FEATURE.blurb}</p>
          <div className="sp-feature-meta">
            <span className="mono">{usd(FEATURE.price)}</span>
            <span className="cta-quiet">View the tee <span aria-hidden>→</span></span>
          </div>
          {FEATURE.credit && <p className="meta sp-credit">{FEATURE.credit}</p>}
        </div>
      </Link>

      <div className="sp-grid">
        {REST.map((p, i) => (
          <Link key={p.slug} href={`/brand/supply/${p.slug}`} className="sp-card">
            <div className="sp-tile">
              <ProductImage slug={p.slug} viewId={tileOf(p)} priority={i < 3} />
              <span className="sp-badge">Obj. {String(i + 2).padStart(2, '0')}</span>
            </div>
            <div className="sp-card-meta">
              <span className="sp-card-name">
                {p.line && <span className="sp-light" style={{ background: p.line.light }} title={p.line.name} />}
                {p.name}
              </span>
              <span className="sp-card-price">{usd(p.price)}</span>
            </div>
          </Link>
        ))}
      </div>
    </main>
  );
}
