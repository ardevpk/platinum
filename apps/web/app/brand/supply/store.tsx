'use client';

// The Supply shell: header, cart state and the cart drawer. The cart lives
// in React state and is mirrored to localStorage as a convenience; checkout
// stays closed until the store launches.

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Wordmark } from '../_kit/mark';
import { bySlug, usd } from './products';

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

  return (
    <Ctx.Provider value={cart}>
      <div className="bb bb-paper" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
        <header className="supply-head">
          <Link href="/brand" className="meta supply-back" aria-label="Brand">←<span className="supply-back-t"> Brand</span></Link>
          <Link href="/brand/supply" aria-label="PLATINUM Supply" style={{ color: '#111' }}>
            <Wordmark size={15} suffix="Supply" />
          </Link>
          <button className="supply-cart" onClick={() => setOpen(true)} aria-label={`Cart, ${count} items`}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
              <path d="M5 8h14l-1.2 12H6.2L5 8Z" /><path d="M9 8V6.5a3 3 0 0 1 6 0V8" />
            </svg>
            {count > 0 && <span className="supply-count">{count}</span>}
          </button>
        </header>
        <div style={{ flex: 1 }}>{children}</div>
        <footer className="supply-foot">
          <span>© 2026 Platinum</span>
          <span>Drop 001 · Every print drawn from a seeded plate</span>
          <Link href="/brand">Brand system</Link>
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
      <div className="supply-scrim" data-open={open ? 1 : 0} onClick={() => setOpen(false)} />
      <aside className="supply-drawer" data-open={open ? 1 : 0} aria-hidden={!open} aria-label="Cart">
        <div className="supply-drawer-head">
          <span className="mono" style={{ fontSize: 13, letterSpacing: '0.06em' }}>CART</span>
          <button className="meta" onClick={() => setOpen(false)}>Close ✕</button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {lines.length === 0 && <p className="mono" style={{ padding: 24, fontSize: 13, color: '#8a8a85' }}>Your cart is empty.</p>}
          {lines.map((l) => {
            const p = bySlug(l.slug)!;
            return (
              <div key={`${l.slug}-${l.size}`} className="supply-line">
                <div>
                  <Link href={`/brand/supply/${p.slug}`} onClick={() => setOpen(false)} className="mono" style={{ fontSize: 13 }}>{p.name}</Link>
                  <div className="meta" style={{ marginTop: 4 }}>{p.colorway} · {l.size}</div>
                  <div className="supply-qty">
                    <button onClick={() => setQty(l.slug, l.size, l.qty - 1)} aria-label="Decrease">−</button>
                    <span className="mono">{l.qty}</span>
                    <button onClick={() => setQty(l.slug, l.size, l.qty + 1)} aria-label="Increase">+</button>
                    <button className="meta" style={{ marginLeft: 12, textDecoration: 'underline' }} onClick={() => remove(l.slug, l.size)}>Remove</button>
                  </div>
                </div>
                <span className="mono" style={{ fontSize: 13 }}>{usd(p.price * l.qty)}</span>
              </div>
            );
          })}
        </div>
        <div className="supply-drawer-foot">
          <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 14 }}>
            <span>SUBTOTAL</span><span>{usd(total)}</span>
          </div>
          <button className="btn btn-solid" disabled style={{ width: '100%', height: 44, justifyContent: 'center', opacity: 0.45, cursor: 'not-allowed' }}>
            Checkout — opens at launch
          </button>
          <p className="meta" style={{ marginTop: 10, textTransform: 'none', letterSpacing: 0 }}>Shipping and taxes calculated at checkout.</p>
        </div>
      </aside>
    </>
  );
}

const SUPPLY_CSS = `
.bb-paper .supply-head { position: sticky; top: 0; z-index: 20; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 84px; padding: 0 16px; background: rgba(251,251,250,0.92); backdrop-filter: blur(8px); }
@media (min-width: 720px) { .bb-paper .supply-head { padding: 0 40px; } }
.bb-paper .supply-back { justify-self: start; color: #8a8a85; }
@media (max-width: 520px) { .bb-paper .supply-back-t { display: none; } }
.bb-paper .supply-back:hover { color: #141414; }
.bb-paper .supply-cart { justify-self: end; position: relative; background: none; border: 0; color: #141414; cursor: pointer; padding: 6px; }
.bb-paper .supply-count { position: absolute; top: -2px; right: -4px; min-width: 16px; height: 16px; padding: 0 4px; background: #141414; color: #fbfbfa; font: 500 10px/16px var(--mono); text-align: center; }
.bb-paper .supply-foot { display: flex; flex-wrap: wrap; gap: 8px 28px; justify-content: space-between; padding: 28px 16px 36px; border-top: 1px solid var(--hair); font: 400 11px var(--mono); letter-spacing: 0.06em; text-transform: uppercase; color: #8a8a85; }
@media (min-width: 720px) { .bb-paper .supply-foot { padding: 28px 40px 40px; } }
.bb-paper .supply-scrim { position: fixed; inset: 0; z-index: 40; background: rgba(10,10,10,0.25); opacity: 0; pointer-events: none; transition: opacity .2s; }
.bb-paper .supply-scrim[data-open='1'] { opacity: 1; pointer-events: auto; }
.bb-paper .supply-drawer { position: fixed; top: 0; right: 0; bottom: 0; z-index: 41; width: min(420px, 100vw); background: #fbfbfa; border-left: 1px solid var(--hair); display: flex; flex-direction: column; transform: translateX(100%); transition: transform .25s cubic-bezier(.2,.7,.2,1); }
.bb-paper .supply-drawer[data-open='1'] { transform: none; }
.bb-paper .supply-drawer-head { display: flex; justify-content: space-between; align-items: center; height: 64px; padding: 0 24px; border-bottom: 1px solid var(--hair); }
.bb-paper .supply-drawer-head button { background: none; border: 0; cursor: pointer; }
.bb-paper .supply-line { display: flex; justify-content: space-between; gap: 16px; padding: 20px 24px; border-bottom: 1px solid var(--hair); }
.bb-paper .supply-qty { display: flex; align-items: center; gap: 10px; margin-top: 12px; font-size: 13px; }
.bb-paper .supply-qty button { background: none; border: 1px solid var(--hair-2); width: 24px; height: 24px; cursor: pointer; color: #141414; }
.bb-paper .supply-qty button.meta { border: 0; width: auto; }
.bb-paper .supply-drawer-foot { padding: 20px 24px 28px; border-top: 1px solid var(--hair); }
.bb-paper .supply-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 40px 14px; padding: 24px 16px 80px; max-width: 1440px; margin: 0 auto; }
@media (min-width: 900px) { .bb-paper .supply-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 56px 32px; padding: 40px 60px 120px; } }
.bb-paper .supply-tile { position: relative; aspect-ratio: 1 / 1; background: #f1f1ef; overflow: hidden; }
.bb-paper .supply-card .supply-tile > div { transition: transform .5s cubic-bezier(.2,.7,.2,1); }
.bb-paper .supply-card:hover .supply-tile > div { transform: scale(1.035); }
.bb-paper .supply-name { margin-top: 16px; text-align: center; font: 400 13px var(--mono); letter-spacing: 0.04em; color: #141414; }
.bb-paper .supply-price { margin-top: 4px; text-align: center; font: 400 12px var(--mono); color: #8a8a85; }
`;
