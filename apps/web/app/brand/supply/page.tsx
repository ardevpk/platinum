import Link from 'next/link';
import { PRODUCTS, usd } from './products';
import { ProductImage } from './mockups';

// The shop: one quiet line naming the drop, then every product on the same
// studio sweep, four across, name and price beneath — nothing else.

export default function SupplyPage() {
  return (
    <main className="sh">
      <p className="sh-drop">Drop 002 — Sandbox Program</p>
      <div className="sh-grid">
        {PRODUCTS.map((p, i) => (
          <Link key={p.slug} href={`/brand/supply/${p.slug}`} className="sh-card">
            <div className="sh-tile">
              <ProductImage slug={p.slug} viewId={p.tile ?? p.views[0].id} priority={i < 4} />
              {i === 0 && <span className="sh-new">New</span>}
            </div>
            <div className="sh-name">{p.name}</div>
            <div className="sh-price">{usd(p.price)}</div>
          </Link>
        ))}
      </div>
      <style>{SHOP_CSS}</style>
    </main>
  );
}

const SHOP_CSS = `
.bb .sh { padding: 12px clamp(16px, 4vw, 56px) 0; }
.bb .sh-drop { margin: 28px 0 56px; text-align: center; font: 400 12px var(--mono); letter-spacing: .08em; color: var(--mute); }
.bb .sh-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 56px 28px; max-width: 1440px; margin: 0 auto; }
@media (max-width: 1100px) { .bb .sh-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 760px) { .bb .sh-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 36px 14px; } .bb .sh-drop { margin: 12px 0 32px; } }
.bb .sh-card { display: block; text-align: center; }
.bb .sh-tile { position: relative; aspect-ratio: 1 / 1; overflow: hidden; background: #e2e2df; }
.bb .sh-tile > div:first-child { transition: transform .7s cubic-bezier(.2,.7,.2,1); }
.bb .sh-card:hover .sh-tile > div:first-child { transform: scale(1.025); }
.bb .sh-new { position: absolute; top: 12px; left: 12px; padding: 3px 7px; background: #0d0d0e; color: #f7f7f5; font: 400 10px var(--mono); letter-spacing: .08em; }
.bb .sh-name { margin-top: 16px; font: 400 13px var(--mono); letter-spacing: .02em; color: var(--fg); }
.bb .sh-price { margin-top: 6px; font: 400 12px var(--mono); color: var(--mute); }
`;
