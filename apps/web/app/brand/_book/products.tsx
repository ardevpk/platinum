'use client';

// The three products as the brand presents them: a banner per product (name,
// one measured line, actions, its plate), then its sub-brand lockup and
// numbered features beside a second plate. Each product owns one light.

import Plate from '../_kit/plate';
import { GENERATORS, type GenId } from '../_kit/gen';
import { Wordmark } from '../_kit/mark';
import { Sect } from './parts';

export const PRODUCTS: {
  id: string; ix: string; name: string; suffix: string; light: string; lightName: string;
  line: string; banner: GenId; plate: GenId; seed: number; cmd: string; points: string[];
}[] = [
  {
    id: 'sandboxes', ix: '01', name: 'Sandboxes', suffix: 'sandboxes', light: '#8b7bff', lightName: 'Ion Violet',
    line: 'MicroVMs for agents that boot in 400 ms.', banner: 'satellite', plate: 'boot', seed: 78,
    cmd: 'pt sandbox create -t pt-base',
    points: ['A Cloud Hypervisor microVM per sandbox, its own kernel', 'Stop, resume, snapshot and fork at any time', 'Egress allowlists; secrets bound to one sandbox', 'Signed preview URLs per port; billed by the second'],
  },
  {
    id: 'volumes', ix: '02', name: 'Volumes', suffix: 'volumes', light: '#3d6bff', lightName: 'Cobalt',
    line: 'One filesystem, mounted into any sandbox.', banner: 'lattice', plate: 'contour', seed: 12,
    cmd: 'pt vol create data',
    points: ['Mount at create time; every sandbox sees the same files', 'Commit and pull, merged per file, last writer wins', 'Read and write files with no sandbox running'],
  },
  {
    id: 'inference', ix: '03', name: 'Inference', suffix: 'inference', light: '#4dff9a', lightName: 'Phosphor',
    line: 'Open models through one OpenAI-compatible API.', banner: 'streaks', plate: 'swarm', seed: 9,
    cmd: 'client.chat.completions.create(…)',
    points: ['Point any OpenAI SDK at Platinum', 'Zero retention on named models', 'The model maker’s standard price, every hour of the day'],
  },
];

export default function Products() {
  return (
    <Sect id="products" n="—" title="Products" kicker="Sandboxes · Volumes · Inference">
      <div style={{ display: 'grid', gap: 28, marginTop: 40 }}>
        {PRODUCTS.map((p) => (
          <article key={p.id} id={p.id} className="frame" style={{ scrollMarginTop: 96, ['--accent' as string]: p.light }}>
            <div style={{ position: 'relative', minHeight: 260, overflow: 'hidden', borderBottom: '1px solid var(--hair)' }}>
              <div className="plate" style={{ position: 'absolute', top: 0, bottom: 0, right: 0, left: '30%' }}>
                <Plate gen={p.banner} seed={p.seed} accent={p.light} />
              </div>
              <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(90deg, var(--ink) 30%, rgba(11,11,13,.6) 52%, rgba(11,11,13,0) 78%)' }} />
              <div style={{ position: 'relative', padding: '28px 28px 32px', maxWidth: 620 }}>
                <h3 className="h-mono" style={{ fontSize: 'clamp(26px, 3vw, 38px)', margin: 0 }}>
                  {p.name}. <span style={{ color: 'var(--mute)' }}>{p.line}</span>
                </h3>
                <div style={{ display: 'flex', gap: 6, marginTop: 22, flexWrap: 'wrap' }}>
                  <span className="btn btn-solid">Start building <span className="chev">›</span></span>
                  <span className="btn btn-ghost">Read the docs</span>
                </div>
                <div className="code" style={{ marginTop: 22 }}><span className="p" style={{ color: p.light }}>$</span> {p.cmd}</div>
              </div>
              <span className="hud" style={{ position: 'absolute', top: 14, right: 16, textAlign: 'right' }}>
                {p.ix}<br /><span className="doto" style={{ fontSize: 18, color: 'var(--paper)' }}>{GENERATORS[p.banner].scale}</span>
              </span>
            </div>
            <div className="bb-prod" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' }}>
              <div style={{ padding: 28, borderRight: '1px solid var(--hair)' }}>
                <div style={{ color: 'var(--paper)', marginBottom: 28 }}><Wordmark size={15} suffix={p.suffix} /></div>
                {p.points.map((pt, i) => (
                  <div key={pt} style={{ display: 'flex', gap: 16, padding: '11px 0', borderTop: '1px solid var(--hair)', fontSize: 14, color: 'var(--fg)' }}>
                    <span className="mono" style={{ color: i === 0 ? p.light : 'var(--mute)', width: 28, flexShrink: 0 }}>{p.ix.slice(1)}.{i + 1}</span>{pt}
                  </div>
                ))}
                <div className="hud" style={{ marginTop: 22, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ width: 10, height: 10, background: p.light }} /> {p.lightName} · {p.light}
                </div>
              </div>
              <div className="plate" style={{ minHeight: 300 }}>
                <span className="hud" style={{ position: 'absolute', top: 12, left: 14, zIndex: 2 }}>Fig. {p.ix}</span>
                <Plate gen={p.plate} seed={p.seed + 3} accent={p.light} />
              </div>
            </div>
          </article>
        ))}
      </div>
      <style>{`@media (max-width: 860px){ .bb .bb-prod{grid-template-columns:1fr!important} .bb .bb-prod > div:first-child{border-right:0!important; border-bottom:1px solid var(--hair)} }`}</style>
    </Sect>
  );
}
