'use client';

// "What are you building?" — three product cards; choosing one swaps a
// single panel (three points, the first commands, the product's one plate).
// The choice lives in the URL hash (#use-volumes) so a link can open it.

import { useEffect, useState } from 'react';
import Viewfinder from './viewfinder';
import { PRODUCTS, type ProductId } from './products';
import { jumpTo } from './site-header';

const HASH = 'use-';

export default function Picker() {
  const [id, setId] = useState<ProductId>('sandboxes');

  useEffect(() => {
    const read = () => {
      const h = window.location.hash.slice(1);
      if (h.startsWith(HASH)) {
        const want = h.slice(HASH.length) as ProductId;
        if (PRODUCTS.some((p) => p.id === want)) setId(want);
      }
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  const choose = (next: ProductId) => {
    setId(next);
    history.replaceState(null, '', `#${HASH}${next}`);
  };

  const p = PRODUCTS.find((x) => x.id === id)!;

  return (
    <div className="ps-pick" style={{ ['--light' as string]: p.light }}>
      <div className="ps-pick-cards" role="tablist" aria-label="Choose a product">
        {PRODUCTS.map((x) => (
          <button key={x.id} type="button" role="tab" aria-selected={x.id === id} aria-controls="ps-pick-panel"
            className="ps-card" data-on={x.id === id ? '1' : '0'} style={{ ['--light' as string]: x.light }}
            onClick={() => choose(x.id)}>
            <span className="top"><span className="sq" /><span className="ix">{x.ix}</span></span>
            <span className="nm">{x.name}</span>
            <span className="ln">{x.line}</span>
          </button>
        ))}
      </div>
      <div id="ps-pick-panel" className="ps-pick-panel" role="tabpanel" aria-label={p.name}>
        <div className="ps-pick-copy">
          <h3>{p.pick.title}</h3>
          <ul>
            {p.pick.points.map((pt) => <li key={pt}>{pt}</li>)}
          </ul>
          <div className="ps-code">
            <div className="ps-code-h"><span>{p.pick.file}</span><span>{p.name.toLowerCase()}</span></div>
            <pre>{p.pick.code.map((l, i) => (
              <span key={i}>{p.pick.file === 'terminal' && <span className="p">$ </span>}{l}{'\n'}</span>
            ))}</pre>
          </div>
          <a href={`#${p.id}`} className="ps-more" onClick={(e) => { e.preventDefault(); jumpTo(`#${p.id}`); }}>More on {p.name.toLowerCase()} <span>→</span></a>
        </div>
        <Viewfinder key={p.id} g={p.pick.g} seed={p.pick.seed} accent={p.light}
          tag={<>{p.name} · <b style={{ color: p.light }}>{p.ix}</b></>} label={p.lightName} className="ps-pick-vf" />
      </div>
    </div>
  );
}
