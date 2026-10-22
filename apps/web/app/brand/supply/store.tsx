'use client';

// The Supply shell: a calm, light storefront. A thin header (shop links,
// the PLATINUM supply lockup centred, the cart), the page, a quiet footer,
// and the cart drawer. Cart state lives here, mirrored to localStorage as a
// convenience; checkout stays closed until the store launches.

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Wordmark } from '../_kit/mark';
import { bySlug, usd } from './products';
import { ProductImage } from './mockups';

type Line = { slug: string; size: string; qty: number };
type Cart = {
  lines: Line[];
  open: boolean;
  setOpen: (v: boolean) => void;
  add: (slug: string, size: string) => void;
  remove: (slug: string, size: string) => void;
  setQty: (slug: string, size: string, qty: number) => void;
};

const Ctx = createContext<Cart | null>(null);
const KEY = 'pt-supply-cart';

export function useCart() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useCart outside SupplyShell');
  return c;
}

export default function SupplyShell({ children }: { children: React.ReactNode }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) setLines((JSON.parse(raw) as Line[]).filter((l) => bySlug(l.slug)));
    } catch {}
  }, []);
  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(lines)); } catch {}
  }, [lines]);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open]);

  const add = useCallback((slug: string, size: string) => {
    setLines((ls) => {
      const hit = ls.find((l) => l.slug === slug && l.size === size);
      return hit ? ls.map((l) => (l === hit ? { ...l, qty: l.qty + 1 } : l)) : [...ls, { slug, size, qty: 1 }];
    });
    setOpen(true);
  }, []);
  const remove = useCallback((slug: string, size: string) => setLines((ls) => ls.filter((l) => !(l.slug === slug && l.size === size))), []);
  const setQty = useCallback((slug: string, size: string, qty: number) =>
    setLines((ls) => (qty <= 0 ? ls.filter((l) => !(l.slug === slug && l.size === size)) : ls.map((l) => (l.slug === slug && l.size === size ? { ...l, qty } : l)))), []);

  const cart = useMemo(() => ({ lines, open, setOpen, add, remove, setQty }), [lines, open, add, remove, setQty]);
  const count = lines.reduce((n, l) => n + l.qty, 0);
  const path = usePathname();

  return (
    <Ctx.Provider value={cart}>
      <div className="bb book bb-paper sp" data-type="hybrid">
        <header className="sp-head">
          <nav className="sp-nav">
            <Link href="/brand/supply" data-on={path === '/brand/supply' ? 1 : 0}>Shop</Link>
            <Link href="/brand/supply/files" data-on={path === '/brand/supply/files' ? 1 : 0}>Print files</Link>
          </nav>
          <Link href="/brand/supply" className="sp-logo" aria-label="PLATINUM Supply"><Wordmark size={15} suffix="supply" /></Link>
          <button className="sp-cart" onClick={() => setOpen(true)} aria-label={`Cart, ${count} items`}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
              <path d="M5 8h14l-1.2 12.5H6.2L5 8Z" /><path d="M9 8V6.5a3 3 0 0 1 6 0V8" />
            </svg>
            {count > 0 && <span className="sp-count">{count}</span>}
          </button>
        </header>
        <div className="sp-body">{children}</div>
        <footer className="sp-foot">
          <div className="sp-foot-links">
            <Link href="/brand/supply">Shop</Link>
            <Link href="/brand/supply/files">Print files</Link>
            <Link href="/brand">Brand</Link>
            <Link href="/brand/site">platinum.dev</Link>
          </div>
          <div className="sp-foot-meta">© 2026 Platinum · Drop 002 · Every print drawn in code</div>
        </footer>
        <Drawer />
      </div>
      <style>{SUPPLY_CSS}</style>
    </Ctx.Provider>
  );
}

function Drawer() {
  const { lines, open, setOpen, remove, setQty } = useCart();
  const total = lines.reduce((n, l) => n + (bySlug(l.slug)?.price ?? 0) * l.qty, 0);
  return (
    <>
      <div className="sp-scrim" data-open={open ? 1 : 0} onClick={() => setOpen(false)} />
      <aside className="sp-drawer" data-open={open ? 1 : 0} aria-hidden={!open} aria-label="Cart">
        <div className="sp-drawer-head">
          <span className="sp-drawer-title">Cart</span>
          <button className="sp-x" onClick={() => setOpen(false)} aria-label="Close cart">Close</button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {lines.length === 0 && (
            <div className="sp-empty">
              <p>Your cart is empty.</p>
              <button className="sp-link" onClick={() => setOpen(false)}>Continue shopping</button>
            </div>
          )}
          {lines.map((l) => {
            const p = bySlug(l.slug)!;
            return (
              <div key={`${l.slug}-${l.size}`} className="sp-line">
                <div className="sp-line-img"><ProductImage slug={p.slug} viewId={p.tile ?? p.views[0].id} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Link href={`/brand/supply/${p.slug}`} onClick={() => setOpen(false)} className="sp-line-name">{p.name}</Link>
                  <div className="sp-line-meta">{p.colorway} · {l.size}</div>
                  <div className="sp-qty">
                    <button onClick={() => setQty(l.slug, l.size, l.qty - 1)} aria-label="Decrease">−</button>
                    <span>{l.qty}</span>
                    <button onClick={() => setQty(l.slug, l.size, l.qty + 1)} aria-label="Increase">+</button>
                    <button className="sp-rm" onClick={() => remove(l.slug, l.size)}>Remove</button>
                  </div>
                </div>
                <span className="sp-line-price">{usd(p.price * l.qty)}</span>
              </div>
            );
          })}
        </div>
        <div className="sp-drawer-foot">
          <div className="sp-sub"><span>Subtotal</span><span>{usd(total)}</span></div>
          <button className="sp-checkout" disabled>Checkout — opens at launch</button>
          <p className="sp-note">Shipping and taxes calculated at checkout.</p>
        </div>
      </aside>
    </>
  );
}

const SUPPLY_CSS = `
.bb.sp { --ink: #f7f7f5; --ink-2: #efefec; --hair: #e2e2de; --hair-2: #cbcbc6; --mute: #8d8d87; --dim: #5a5a55; --fg: #1a1a1a; --paper: #0d0d0e;
  background: #f7f7f5; color: #1a1a1a; min-height: 100vh; display: flex; flex-direction: column; }
.bb.sp ::selection { background: #0d0d0e; color: #f7f7f5; }
.bb .sp-head { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 76px; padding: 0 clamp(16px, 4vw, 56px); }
.bb .sp-nav { display: flex; gap: 26px; }
.bb .sp-nav a { font: 400 12px var(--mono); letter-spacing: .04em; color: var(--dim); }
.bb .sp-nav a[data-on='1'], .bb .sp-nav a:hover { color: var(--fg); }
.bb .sp-logo { color: #0d0d0e; justify-self: center; }
.bb .sp-cart { justify-self: end; position: relative; display: grid; place-items: center; width: 40px; height: 40px; background: none; border: 0; color: var(--fg); cursor: pointer; }
.bb .sp-count { position: absolute; top: 4px; right: 2px; min-width: 16px; height: 16px; padding: 0 4px; display: grid; place-items: center; background: #0d0d0e; color: #f7f7f5; font: 500 10px/1 var(--mono); }
@media (max-width: 640px) {
  .bb .sp-head { grid-template-columns: auto 1fr auto; height: 64px; gap: 12px; }
  .bb .sp-nav { gap: 14px; }
  .bb .sp-nav a:nth-child(2) { display: none; }
  .bb .sp-logo { justify-self: center; transform: scale(.86); }
}
.bb .sp-body { flex: 1; }
.bb .sp-foot { margin-top: 120px; padding: 40px clamp(16px, 4vw, 56px) 48px; border-top: 1px solid var(--hair); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 16px 32px; }
.bb .sp-foot-links { display: flex; flex-wrap: wrap; gap: 24px; }
.bb .sp-foot-links a { font: 400 12px var(--mono); color: var(--dim); }
.bb .sp-foot-links a:hover { color: var(--fg); }
.bb .sp-foot-meta { font: 400 12px var(--mono); color: var(--mute); }

.bb .sp-scrim { position: fixed; inset: 0; z-index: 40; background: rgba(20,20,20,.28); opacity: 0; pointer-events: none; transition: opacity .2s; }
.bb .sp-scrim[data-open='1'] { opacity: 1; pointer-events: auto; }
.bb .sp-drawer { position: fixed; top: 0; right: 0; bottom: 0; z-index: 41; width: min(420px, 100vw); background: #f7f7f5; border-left: 1px solid var(--hair); display: flex; flex-direction: column; transform: translateX(100%); transition: transform .25s cubic-bezier(.2,.7,.2,1); }
.bb .sp-drawer[data-open='1'] { transform: none; box-shadow: -24px 0 60px rgba(0,0,0,.08); }
.bb .sp-drawer-head { display: flex; justify-content: space-between; align-items: center; height: 64px; padding: 0 24px; border-bottom: 1px solid var(--hair); }
.bb .sp-drawer-title { font: 400 13px var(--mono); letter-spacing: .04em; color: var(--fg); }
.bb .sp-x, .bb .sp-link { background: none; border: 0; cursor: pointer; font: 400 12px var(--mono); color: var(--dim); text-decoration: underline; text-underline-offset: 3px; padding: 0; }
.bb .sp-empty { padding: 32px 24px; font: 400 14px var(--sans); color: var(--dim); }
.bb .sp-empty p { margin: 0 0 12px; }
.bb .sp-line { display: flex; justify-content: space-between; gap: 16px; padding: 20px 24px; border-bottom: 1px solid var(--hair); }
.bb .sp-line-img { position: relative; width: 72px; height: 72px; flex-shrink: 0; overflow: hidden; background: #e2e2df; }
.bb .sp-line-name { font: 400 14px var(--sans); color: var(--fg); }
.bb .sp-line-meta { font: 400 12px var(--mono); color: var(--mute); margin-top: 4px; }
.bb .sp-line-price { font: 400 13px var(--mono); color: var(--fg); white-space: nowrap; }
.bb .sp-qty { display: flex; align-items: center; gap: 10px; margin-top: 12px; font: 400 13px var(--mono); }
.bb .sp-qty button { background: none; border: 1px solid var(--hair-2); width: 26px; height: 26px; cursor: pointer; color: var(--fg); }
.bb .sp-qty .sp-rm { border: 0; width: auto; margin-left: 10px; text-decoration: underline; text-underline-offset: 3px; color: var(--dim); font: 400 12px var(--mono); }
.bb .sp-drawer-foot { padding: 20px 24px 28px; border-top: 1px solid var(--hair); }
.bb .sp-sub { display: flex; justify-content: space-between; font: 400 13px var(--mono); margin-bottom: 14px; }
.bb .sp-checkout { width: 100%; height: 46px; border: 0; background: #0d0d0e; color: #f7f7f5; font: 400 12px var(--mono); letter-spacing: .04em; opacity: .4; cursor: not-allowed; }
.bb .sp-note { margin: 10px 0 0; font: 400 12px var(--sans); color: var(--mute); }

.bb .pv-loading { background-image: linear-gradient(110deg, transparent 40%, rgba(255,255,255,.35) 50%, transparent 60%); background-size: 200% 100%; animation: sp-shim 1.4s linear infinite; }
@keyframes sp-shim { to { background-position: -200% 0; } }
`;
