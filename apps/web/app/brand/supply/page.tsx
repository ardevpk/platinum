import Link from 'next/link';
import { PRODUCTS, usd } from './products';
import { ProductImage } from './mockups';

export default function SupplyPage() {
  return (
    <main>
      <section style={{ padding: '44px 24px 36px', borderBottom: '1px solid var(--hair)' }}>
        <div className="hud">Drop 002 · Sandbox Program</div>
        <h1 className="h-mono" style={{ fontSize: 'clamp(28px, 3.6vw, 44px)', margin: '14px 0 12px', maxWidth: 720 }}>
          Every agent gets its own computer. <span style={{ color: 'var(--mute)' }}>Every crew gets the patch.</span>
        </h1>
        <p className="lede" style={{ margin: 0 }}>Garments and objects from the Sandbox Program: the compute unit, the launch, the scale, the swarm. Printed and stitched from line art drawn in code.</p>
      </section>
      <div className="sp-grid">
        {PRODUCTS.map((p, i) => (
          <Link key={p.slug} href={`/brand/supply/${p.slug}`} className="sp-card">
            <div className="sp-tile">
              <ProductImage slug={p.slug} viewId={p.views[0].id} priority={i < 4} />
              <span className="hud" style={{ position: 'absolute', top: 12, left: 12, zIndex: 2, color: 'var(--paper)', background: 'rgba(11,11,13,.82)', padding: '4px 7px' }}>
                Obj. {String(i + 1).padStart(2, '0')}
              </span>
            </div>
            <div className="sp-card-meta">
              <span className="sp-card-name">{p.name}</span>
              <span className="sp-card-price">{usd(p.price)}</span>
            </div>
          </Link>
        ))}
      </div>
    </main>
  );
}
