import Link from 'next/link';
import { PRODUCTS, usd } from './products';
import { ProductImage } from './mockups';

export default function SupplyPage() {
  return (
    <main>
      <div className="mono" style={{ textAlign: 'center', fontSize: 11, letterSpacing: '0.14em', color: '#8a8a85', paddingTop: 12 }}>
        DROP 001 — SPECIMEN
      </div>
      <div className="supply-grid">
        {PRODUCTS.map((p) => (
          <Link key={p.slug} href={`/brand/supply/${p.slug}`} className="supply-card">
            <div className="supply-tile">
              <div style={{ position: 'absolute', inset: '4%' }}>
                <ProductImage p={p} view={p.hero} />
              </div>
            </div>
            <div className="supply-name">{p.name}</div>
            <div className="supply-price">{usd(p.price)}</div>
          </Link>
        ))}
      </div>
    </main>
  );
}
