'use client';

// The Supply shell, laid out like platinum.dev: a sticky left pane (the
// violet grain field with the drop's hero, or the open product's print) and
// the store on the right. Cart state lives here, mirrored to localStorage as
// a convenience; checkout stays closed until the store launches.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Wordmark } from '../_kit/mark';
import { grainField } from '../_kit/space';
import { bySlug, PRODUCTS, usd } from './products';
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
      <div className="bb book sp" data-type="hybrid">
        <Pane path={path} />
        <div className="sp-main">
          <header className="sp-head">
            <nav className="sp-tabs">
              <Link href="/brand/supply" data-on={path === '/brand/supply' ? 1 : 0}>Drop 002</Link>
              <Link href="/brand/supply/files" data-on={path === '/brand/supply/files' ? 1 : 0}>Print files</Link>
              <Link href="/brand">Brand</Link>
            </nav>
            <button className="sp-cart" onClick={() => setOpen(true)} aria-label={`Cart, ${count} items`}>
              Cart <span className="doto" style={{ fontSize: 15 }}>{String(count).padStart(2, '0')}</span>
            </button>
          </header>
          <div style={{ flex: 1 }}>{children}</div>
          <footer className="sp-foot">
            <span>© 2026 Platinum</span>
            <span>Drop 002 · Sandbox Program</span>
            <span>Every print drawn in code</span>
          </footer>
        </div>
        <Drawer />
      </div>
      <style>{SUPPLY_CSS}</style>
    </Ctx.Provider>
  );
}

/** The left pane: violet grain, the drop's hero cycling, or the open product. */
function Pane({ path }: { path: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const slug = path.split('/')[3];
  const product = slug ? bySlug(slug) : undefined;
  const [i, setI] = useState(0);

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const draw = () => {
      const r = c.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
      c.width = w; c.height = h;
      c.getContext('2d')!.drawImage(grainField(w, h, 2026, '#7d6cf0'), 0, 0);
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (product || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const t = setInterval(() => setI((n) => (n + 1) % PRODUCTS.length), 4200);
    return () => clearInterval(t);
  }, [product]);

  const hero = product ?? PRODUCTS[i];
  const heroView = product ? hero.views.find((v) => 'flat' in v)?.id ?? hero.views[0].id : hero.tile ?? hero.views[0].id;
  return (
    <aside className="sp-pane">
      <canvas ref={ref} className="sp-grain" aria-hidden />
      <div className="sp-pane-top">
        <Link href="/brand/supply" style={{ color: 'var(--paper)' }} aria-label="PLATINUM Supply"><Wordmark size={13} suffix="supply" /></Link>
        <div className="hud" style={{ textAlign: 'right', lineHeight: 1.6 }}>
          Drop<br /><span className="doto" style={{ fontSize: 18, color: 'var(--paper)' }}>002</span>
        </div>
      </div>
      <Link href={`/brand/supply/${hero.slug}`} className="sp-hero" key={`${hero.slug}:${heroView}`}>
        <span className="corner-tick tl" /><span className="corner-tick tr" /><span className="corner-tick bl" /><span className="corner-tick br" />
        <div className="sp-hero-img"><ProductImage slug={hero.slug} viewId={heroView} priority /></div>
      </Link>
      <div className="sp-pane-bot">
        <div>
          <div className="hud">{product ? 'Print file' : `Object ${String(PRODUCTS.indexOf(hero) + 1).padStart(2, '0')} / ${String(PRODUCTS.length).padStart(2, '0')}`}</div>
          <div style={{ fontSize: 15, color: 'var(--paper)', marginTop: 6, letterSpacing: '-0.01em' }}>{hero.name}</div>
        </div>
        <div className="mono" style={{ fontSize: 13, color: 'var(--dim)' }}>{usd(hero.price)}</div>
      </div>
    </aside>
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
          <span className="hud" style={{ color: 'var(--fg)' }}>Cart</span>
          <button className="hud" onClick={() => setOpen(false)}>Close ✕</button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {lines.length === 0 && <p className="mono" style={{ padding: 24, fontSize: 13, color: 'var(--mute)' }}>Nothing in the hold yet.</p>}
          {lines.map((l) => {
            const p = bySlug(l.slug)!;
            return (
              <div key={`${l.slug}-${l.size}`} className="sp-line">
                <div className="sp-line-img"><ProductImage slug={p.slug} viewId={p.tile ?? p.views[0].id} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Link href={`/brand/supply/${p.slug}`} onClick={() => setOpen(false)} className="mono" style={{ fontSize: 13, color: 'var(--paper)' }}>{p.name}</Link>
                  <div className="meta" style={{ marginTop: 4 }}>{p.colorway} · {l.size}</div>
                  <div className="sp-qty">
                    <button onClick={() => setQty(l.slug, l.size, l.qty - 1)} aria-label="Decrease">−</button>
                    <span className="mono">{l.qty}</span>
                    <button onClick={() => setQty(l.slug, l.size, l.qty + 1)} aria-label="Increase">+</button>
                    <button className="meta sp-rm" onClick={() => remove(l.slug, l.size)}>Remove</button>
                  </div>
                </div>
                <span className="mono" style={{ fontSize: 13 }}>{usd(p.price * l.qty)}</span>
              </div>
            );
          })}
        </div>
        <div className="sp-drawer-foot">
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
.bb.sp { display: grid; grid-template-columns: 1fr; min-height: 100vh; }
@media (min-width: 1024px) { .bb.sp { grid-template-columns: minmax(380px, 40vw) minmax(0, 1fr); } }
.bb .sp-pane { position: relative; height: 62vh; min-height: 440px; overflow: hidden; border-bottom: 1px solid var(--hair); display: flex; flex-direction: column; justify-content: space-between; }
@media (min-width: 1024px) { .bb .sp-pane { position: sticky; top: 0; height: 100vh; border-bottom: 0; border-right: 1px solid var(--hair); } }
.bb .sp-grain { position: absolute; inset: 0; width: 100%; height: 100%; image-rendering: pixelated; }
.bb .sp-pane-top, .bb .sp-pane-bot { position: relative; z-index: 2; display: flex; justify-content: space-between; align-items: flex-start; padding: 22px 24px; }
.bb .sp-pane-bot { align-items: flex-end; }
.bb .sp-hero { position: relative; z-index: 2; align-self: center; width: min(78%, 62vh); aspect-ratio: 1 / 1; display: block; padding: 14px; }
.bb .sp-hero-img { position: relative; width: 100%; height: 100%; box-shadow: 0 30px 80px rgba(0,0,0,.55); animation: sp-in .6s cubic-bezier(.2,.7,.2,1); }
@keyframes sp-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
.bb .sp-main { display: flex; flex-direction: column; min-width: 0; }
.bb .sp-head { position: sticky; top: 0; z-index: 20; display: flex; align-items: stretch; justify-content: space-between; height: 56px; background: var(--ink); border-bottom: 1px solid var(--hair); }
.bb .sp-tabs { display: flex; }
.bb .sp-tabs a { display: flex; align-items: center; padding: 0 20px; font: 400 11px var(--mono); letter-spacing: .16em; text-transform: uppercase; color: var(--dim); border-right: 1px solid var(--hair); box-shadow: inset 0 -2px 0 transparent; }
.bb .sp-tabs a[data-on='1'] { color: var(--paper); box-shadow: inset 0 -2px 0 var(--paper); }
.bb .sp-tabs a:hover { color: var(--paper); }
@media (max-width: 520px) { .bb .sp-tabs a { padding: 0 12px; letter-spacing: .1em; } }
.bb .sp-cart { display: flex; align-items: center; gap: 10px; padding: 0 22px; background: var(--paper); color: var(--ink); border: 0; font: 500 11px var(--mono); letter-spacing: .18em; text-transform: uppercase; cursor: pointer; }
.bb .sp-cart .doto { color: var(--ink); }
.bb .sp-foot { display: flex; flex-wrap: wrap; gap: 8px 28px; justify-content: space-between; padding: 28px 24px 36px; border-top: 1px solid var(--hair); font: 400 10px var(--mono); letter-spacing: .16em; text-transform: uppercase; color: var(--mute); }
.bb .sp-scrim { position: fixed; inset: 0; z-index: 40; background: rgba(0,0,0,.5); opacity: 0; pointer-events: none; transition: opacity .2s; }
.bb .sp-scrim[data-open='1'] { opacity: 1; pointer-events: auto; }
.bb .sp-drawer { position: fixed; top: 0; right: 0; bottom: 0; z-index: 41; width: min(420px, 100vw); background: var(--ink); border-left: 1px solid var(--hair); display: flex; flex-direction: column; transform: translateX(100%); transition: transform .25s cubic-bezier(.2,.7,.2,1); }
.bb .sp-drawer[data-open='1'] { transform: none; }
.bb .sp-drawer-head { display: flex; justify-content: space-between; align-items: center; height: 56px; padding: 0 24px; border-bottom: 1px solid var(--hair); }
.bb .sp-drawer-head button { background: none; border: 0; cursor: pointer; }
.bb .sp-line { display: flex; justify-content: space-between; gap: 16px; padding: 20px 24px; border-bottom: 1px solid var(--hair); }
.bb .sp-line-img { position: relative; width: 64px; height: 64px; flex-shrink: 0; overflow: hidden; background: #dededb; }
.bb .sp-qty { display: flex; align-items: center; gap: 10px; margin-top: 12px; font-size: 13px; }
.bb .sp-qty button { background: none; border: 1px solid var(--hair-2); width: 24px; height: 24px; cursor: pointer; color: var(--fg); }
.bb .sp-qty .sp-rm { border: 0; width: auto; margin-left: 12px; text-decoration: underline; }
.bb .sp-drawer-foot { padding: 20px 24px 28px; border-top: 1px solid var(--hair); }
.bb .sp-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border-left: 1px solid var(--hair); }
@media (max-width: 560px) { .bb .sp-grid { grid-template-columns: 1fr; } }
@media (min-width: 1400px) { .bb .sp-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.bb .sp-card { display: block; border-right: 1px solid var(--hair); border-bottom: 1px solid var(--hair); }
.bb .sp-tile { position: relative; aspect-ratio: 1 / 1; overflow: hidden; background: #dededb; }
.bb .sp-badge { position: absolute; top: 12px; left: 12px; z-index: 2; padding: 4px 7px; background: rgba(11,11,13,.86); color: var(--paper); font: 400 10px var(--mono); letter-spacing: .14em; text-transform: uppercase; }
.bb .sp-intro { padding: 44px 24px 36px; border-bottom: 1px solid var(--hair); }
.bb .sp-feature { display: grid; grid-template-columns: 1fr; border-bottom: 1px solid var(--hair); border-left: 1px solid var(--hair); }
@media (min-width: 1100px) { .bb .sp-feature { grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); } }
.bb .sp-feature-img { position: relative; aspect-ratio: 1 / 1; overflow: hidden; background: #dededb; border-right: 1px solid var(--hair); }
.bb .sp-feature-img > div { transition: transform .6s cubic-bezier(.2,.7,.2,1); }
.bb .sp-feature:hover .sp-feature-img > div { transform: scale(1.02); }
.bb .sp-feature-copy { display: flex; flex-direction: column; justify-content: flex-end; gap: 14px; padding: 28px 28px 32px; border-right: 1px solid var(--hair); }
.bb .sp-feature-name { font: 400 clamp(28px, 2.6vw, 38px)/1.08 var(--display); letter-spacing: -0.035em; color: var(--paper); }
.bb .sp-feature-blurb { margin: 0; font: 400 16px/1.5 var(--sans); color: var(--dim); max-width: 32em; }
.bb .sp-feature-meta { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding-top: 16px; border-top: 1px solid var(--hair); font-size: 14px; color: var(--fg); }
.bb .sp-credit { margin: 0; text-transform: none; letter-spacing: 0; color: var(--mute); }
.bb .sp-tile > div { transition: transform .6s cubic-bezier(.2,.7,.2,1); }
.bb .sp-card:hover .sp-tile > div { transform: scale(1.03); }
.bb .sp-card-meta { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 14px 16px 18px; }
.bb .sp-card-name { display: inline-flex; align-items: center; gap: 8px; font: 400 15px var(--sans); color: var(--paper); letter-spacing: -0.01em; }
.bb .sp-light { width: 8px; height: 8px; flex-shrink: 0; }
.bb .sp-card-price { font: 400 12px var(--mono); color: var(--dim); white-space: nowrap; }
.bb .pv-loading { background-image: linear-gradient(110deg, transparent 40%, rgba(255,255,255,.04) 50%, transparent 60%); background-size: 200% 100%; animation: sp-shim 1.4s linear infinite; }
@keyframes sp-shim { to { background-position: -200% 0; } }
`;
