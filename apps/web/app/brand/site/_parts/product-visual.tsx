'use client';

// A product banner's visual: one of two versions — the earlier plate (boot,
// lattice "matrix", streaks) or the newer product art — picked at random once
// per visit (sessionStorage), after mount so server and client agree. The
// region holds the page background until then and fades the choice in.

import { useEffect, useState } from 'react';
import Plate from '../../_kit/plate';
import type { GenId } from '../../_kit/gen';
import ProductArt from './product-art';

type Kind = 'sandboxes' | 'volumes' | 'inference';
const V1: Record<Kind, { gen: GenId; seed: number }> = {
  sandboxes: { gen: 'boot', seed: 400 }, volumes: { gen: 'lattice', seed: 12 }, inference: { gen: 'streaks', seed: 9 },
};

export default function ProductVisual({ kind, light }: { kind: Kind; light: string }) {
  const [v, setV] = useState<'v1' | 'v2' | null>(null);
  useEffect(() => {
    const key = `pt-art-${kind}`;
    let pick: 'v1' | 'v2' = Math.random() < 0.5 ? 'v1' : 'v2';
    try {
      const saved = sessionStorage.getItem(key);
      if (saved === 'v1' || saved === 'v2') pick = saved; else sessionStorage.setItem(key, pick);
    } catch { /* storage blocked: a fresh pick each load is fine */ }
    setV(pick);
  }, [kind]);

  if (!v) return <div className="pa" aria-hidden />;
  return (
    <div className="pa pv-in" aria-hidden>
      {v === 'v1' ? <Plate gen={V1[kind].gen} seed={V1[kind].seed} accent={light} /> : <ProductArt kind={kind} light={light} />}
    </div>
  );
}
