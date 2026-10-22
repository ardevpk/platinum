'use client';

// Cover studio: compose a blog / launch / social cover from a plate and a
// title, preview it live and export it as a PNG at exact sizes.

import { useState } from 'react';
import Plate, { exportPng } from '../_kit/plate';
import { ACCENTS, GENERATORS, GEN_IDS, type CoverSpec, type GenId } from '../_kit/gen';

const SAMPLES: CoverSpec[] = [
  { gen: 'satellite', seed: 78, accent: '#8b7bff', title: 'Isolation,\nby design', kicker: 'Platinum' },
  { gen: 'rocket', seed: 4, accent: '#8b7bff', title: 'Zero to running', sub: '400 ms', kicker: 'Engineering' },
  { gen: 'swarm', seed: 9, accent: '#8b7bff', title: 'One snapshot,\nhundreds of thousands\nof agents', sub: '×100k', kicker: 'Sandboxes' },
  { gen: 'lattice', seed: 12, accent: '#8b7bff', title: 'Volumes that merge\nper file', kicker: 'Volumes' },
  { gen: 'grain', seed: 33, accent: '#8b7bff', title: 'Secrets bound\nto one sandbox', kicker: 'Security' },
  { gen: 'boot', seed: 5, accent: '#4dff9a', title: 'Every node proves\nits build', sub: 'GO', kicker: 'Infrastructure' },
];

export default function CoverStudio({ accent: bookAccent }: { accent: string }) {
  const [spec, setSpec] = useState<CoverSpec>({ gen: 'satellite', seed: 78, accent: bookAccent, title: 'Snapshot & fork', sub: '×100k', kicker: 'Sandboxes' });
  const set = (p: Partial<CoverSpec>) => setSpec((s) => ({ ...s, ...p }));
  const file = `platinum-cover-${spec.gen}-${spec.seed}`;

  return (
    <div>
      <div className="cells bb-studio" style={{ gridTemplateColumns: 'minmax(0, 1fr) 340px' }}>
        <div className="plate" style={{ aspectRatio: '16 / 9' }}>
          <Plate gen={spec.gen} seed={spec.seed} accent={spec.accent} cover={{ title: spec.title, sub: spec.sub, kicker: spec.kicker, boxed: spec.boxed }} />
        </div>
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Field label="Title (new line = break)">
            <textarea value={spec.title} rows={2} onChange={(e) => set({ title: e.target.value })} style={INPUT} />
          </Field>
          <Field label="Readout (Doto, accent)"><input value={spec.sub ?? ''} onChange={(e) => set({ sub: e.target.value || undefined })} style={INPUT} /></Field>
          <Field label="Kicker"><input value={spec.kicker ?? ''} onChange={(e) => set({ kicker: e.target.value || undefined })} style={INPUT} /></Field>
          <Field label="Plate">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
              {GEN_IDS.map((g) => (
                <button key={g} onClick={() => set({ gen: g as GenId })} className="tag" style={{ cursor: 'pointer', border: spec.gen === g ? '1px solid var(--paper)' : '1px solid transparent', color: spec.gen === g ? 'var(--paper)' : undefined, padding: '6px 4px', textAlign: 'center' }}>
                  {GENERATORS[g].name}
                </button>
              ))}
            </div>
          </Field>
          <Field label="Accent">
            <div style={{ display: 'flex', gap: 6 }}>
              {ACCENTS.map((a) => (
                <button key={a.id} title={a.name} onClick={() => set({ accent: a.hex })}
                  style={{ width: 28, height: 28, background: a.hex, border: spec.accent === a.hex ? '2px solid var(--paper)' : '1px solid var(--hair-2)', cursor: 'pointer' }} />
              ))}
            </div>
          </Field>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button className="btn btn-ghost" onClick={() => set({ seed: Math.floor(Math.random() * 9999) })}>Seed {spec.seed} ↻</button>
            <button className="btn btn-ghost" onClick={() => set({ boxed: !spec.boxed })}>{spec.boxed ? 'Hide' : 'Show'} target</button>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto' }}>
            <button className="btn btn-solid" onClick={() => exportPng(spec, 1600, 900, `${file}-1600.png`)}>PNG 1600 ↓</button>
            <button className="btn btn-line" onClick={() => exportPng(spec, 2400, 1350, `${file}-2400.png`)}>PNG 2400 ↓</button>
            <button className="btn btn-line" onClick={() => exportPng(spec, 1200, 1200, `${file}-sq.png`)}>Square ↓</button>
          </div>
        </div>
      </div>
      <div className="label" style={{ margin: '28px 0 12px' }}>Series examples · click to load</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {SAMPLES.map((s) => (
          <button key={s.title} onClick={() => setSpec(s)} style={{ padding: 0, border: 0, cursor: 'pointer', display: 'block' }}>
            <div className="plate" style={{ aspectRatio: '16 / 9' }}>
              <Plate gen={s.gen} seed={s.seed} accent={s.accent} animate={false} cover={{ title: s.title, sub: s.sub, kicker: s.kicker, boxed: s.boxed }} />
            </div>
          </button>
        ))}
      </div>
      <style>{`@media (max-width: 960px){ .bb .bb-studio{grid-template-columns:1fr!important} }`}</style>
    </div>
  );
}

const INPUT: React.CSSProperties = {
  width: '100%', background: 'var(--ink-2)', border: '1px solid var(--hair-2)', color: 'var(--paper)',
  fontFamily: 'var(--mono)', fontSize: 13, padding: '8px 10px', resize: 'vertical', outline: 'none',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span className="label label-dim" style={{ fontSize: 10 }}>{label}</span>
      {children}
    </label>
  );
}
