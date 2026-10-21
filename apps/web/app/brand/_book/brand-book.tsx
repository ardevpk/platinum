'use client';

// The Platinum brand book, v2. One scrolling document: idea, mark,
// wordmark, color, type, interface, imagery, covers, posters, voice,
// downloads. Every picture on it is drawn live by app/brand/_kit/gen.ts.

import { useState } from 'react';
import Plate, { exportPng } from '../_kit/plate';
import { ACCENTS, GENERATORS, GEN_IDS, type GenId } from '../_kit/gen';
import { PtMark, Wordmark, markPath, type MarkVariant } from '../_kit/mark';
import { ElementTile, FigPlate, Lead, Sect } from './parts';
import CoverStudio from './cover-studio';

const NAV = [
  { id: 'identity', label: 'Identity', ix: '01' },
  { id: 'color', label: 'Color & type', ix: '02' },
  { id: 'imagery', label: 'Imagery', ix: '03' },
  { id: 'applications', label: 'Applications', ix: '04' },
];

function Header() {
  return (
    <header style={{ position: 'sticky', top: 0, zIndex: 20, background: 'var(--ink)', borderBottom: '1px solid var(--hair)' }}>
      <div className="wrap" style={{ display: 'flex', alignItems: 'center', gap: 24, height: 56 }}>
        <a href="/brand" style={{ color: 'var(--paper)' }}><Wordmark size={12} suffix="Brand" /></a>
        <nav className="bb-tabs" style={{ display: 'flex', gap: 4, marginLeft: 16 }}>
          {NAV.map((n) => (
            <a key={n.id} href={`#${n.id}`} className="tab"><span>{n.label}</span><span className="ix">{n.ix}</span></a>
          ))}
        </nav>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 20 }}>
          <a href="/brand/site" className="navlink bb-hide-sm">Site concept</a>
          <a href="/brand/supply" className="navlink bb-hide-sm">Supply</a>
          <a href="#downloads" className="btn btn-solid">Downloads <span className="chev">›</span></a>
        </div>
      </div>
      <style>{`@media (max-width: 980px){ .bb .bb-tabs{display:none!important} } @media (max-width: 620px){ .bb .bb-hide-sm{display:none} }`}</style>
    </header>
  );
}

function Hero({ accent }: { accent: string }) {
  return (
    <section style={{ position: 'relative', height: 'min(92vh, 900px)', minHeight: 620, borderBottom: '1px solid var(--hair)' }}>
      <div className="plate bb-hero-plate" style={{ position: 'absolute', top: 0, bottom: 0, right: 0, left: '28%' }}>
        <Plate gen="lattice" seed={78} accent={accent} />
      </div>
      <style>{`@media (max-width: 860px){ .bb .bb-hero-plate{left:0!important; opacity:.6} }`}</style>
      <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(90deg, rgba(11,11,13,.92) 0%, rgba(11,11,13,.55) 42%, rgba(11,11,13,0) 70%)' }} />
      <div className="wrap" style={{ position: 'relative', height: '100%', display: 'flex', alignItems: 'flex-end', paddingBottom: 56 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="label" style={{ marginBottom: 18 }}>Brand system · v2 · October 2026</div>
          <h1 className="h-display" style={{ fontSize: 'clamp(40px, 6.4vw, 92px)', margin: 0 }}>
            Platinum is element 78.<br />
            <span className="serif" style={{ color: 'var(--dim)', fontSize: '0.92em' }}>Everything else follows from the crystal.</span>
          </h1>
          <p className="lede" style={{ marginTop: 22 }}>
            The identity, the imagery and the voice of the sandbox cloud for agents, drawn from one physical fact:
            platinum crystallises as identical cells, repeated without end. So does our product.
          </p>
          <div style={{ display: 'flex', gap: 6, marginTop: 26, flexWrap: 'wrap' }}>
            <a href="#identity" className="btn btn-solid">Read the system <span className="chev">›</span></a>
            <a href="#covers" className="btn btn-ghost">Cover studio</a>
            <a href="/brand/supply" className="btn btn-ghost">Supply</a>
          </div>
        </div>
        <div className="bb-hide-md" style={{ marginLeft: 40 }}><ElementTile size={210} accent={accent} /></div>
      </div>
      <style>{`@media (max-width: 860px){ .bb .bb-hide-md{display:none} }`}</style>
    </section>
  );
}

const IDEA = [
  { n: '1.1', t: 'The element', d: 'Platinum is noble: it does not corrode and barely reacts with anything. It is what you use when the thing inside must stay exactly as it was. That is isolation.' },
  { n: '1.2', t: 'The crystal', d: 'Platinum is face-centred cubic: one identical cell, 3.92 Å on a side, repeated through the whole solid. A sandbox fleet is that lattice. Every cell is the same, and every cell is sealed.' },
  { n: '1.3', t: 'The specimen', d: 'We present work like a lab presents evidence: numbered plates, measured captions, hairline frames. No mascots, no gradients for their own sake. If a picture is on the page, it shows something real.' },
];

function Idea() {
  return (
    <Sect id="identity" n="00" title="The idea" kicker="Pt · 78 · 195.084 u">
      <Lead title="One cell, repeated." soft="Sealed, identical, measured.">
        The brand is a specimen sheet for a material. The material is compute that agents cannot break out of.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))' }}>
        {IDEA.map((i) => (
          <div key={i.n} style={{ padding: 24, minHeight: 220, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{i.n}</span>
            <div style={{ fontSize: 20, color: 'var(--paper)' }}>{i.t}</div>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--dim)' }}>{i.d}</p>
          </div>
        ))}
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))', borderTop: 0 }}>
        {[['Atomic number', '78'], ['Atomic mass', '195.084 u'], ['Structure', 'FCC'], ['Lattice constant', '3.9242 Å'], ['Density', '21.45 g/cm³'], ['Melting point', '1768 °C']].map(([k, v]) => (
          <div key={k} style={{ padding: '16px 18px' }}>
            <div className="label label-dim" style={{ fontSize: 10 }}>{k}</div>
            <div className="mono" style={{ fontSize: 20, color: 'var(--paper)', marginTop: 6 }}>{v}</div>
          </div>
        ))}
      </div>
    </Sect>
  );
}

function MarkConstruction() {
  // 24-unit grid; knockout 4u = 1/6 of the side, centred.
  const u = 12;
  return (
    <svg viewBox={`-${u * 4} -${u * 4} ${u * 32} ${u * 33}`} style={{ width: '100%', height: '100%' }}>
      {Array.from({ length: 25 }, (_, i) => (
        <g key={i} stroke="#2c2c33" strokeWidth={0.6}>
          <line x1={i * u} y1={0} x2={i * u} y2={24 * u} />
          <line x1={0} y1={i * u} x2={24 * u} y2={i * u} />
        </g>
      ))}
      <path d={markPath('face')} transform={`scale(${u})`} fill="#e8e8ec" fillRule="evenodd" opacity={0.92} />
      <rect x={10 * u} y={10 * u} width={4 * u} height={4 * u} fill="none" stroke="var(--accent)" strokeWidth={1.2} />
      <line x1={0} y1={-u * 1.5} x2={24 * u} y2={-u * 1.5} stroke="#86868d" strokeWidth={0.8} />
      <text x={12 * u} y={-u * 2} fill="#a3a3ab" fontSize={10} textAnchor="middle" fontFamily="var(--mono)">24 u</text>
      <line x1={10 * u} y1={25.5 * u} x2={14 * u} y2={25.5 * u} stroke="var(--accent)" strokeWidth={0.8} />
      <text x={12 * u} y={27.4 * u} fill="var(--accent)" fontSize={10} textAnchor="middle" fontFamily="var(--mono)">4 u · 1/6 · the face atom</text>
      <line x1={-u * 1.5} y1={0} x2={-u * 1.5} y2={24 * u} stroke="#86868d" strokeWidth={0.8} />
      {/* FCC face: the four corner atoms + the centre one */}
      {[[0, 0], [24, 0], [0, 24], [24, 24]].map(([x, y]) => <circle key={`${x}${y}`} cx={x * u} cy={y * u} r={4} fill="none" stroke="var(--accent)" strokeWidth={1} />)}
    </svg>
  );
}

const MARK_ALTS: { v: MarkVariant; name: string; note: string; pick?: boolean }[] = [
  { v: 'face', name: 'Face-centred', note: 'Chosen. The face of a platinum unit cell with its centre atom. Reads as a plain square from across a room; rewards a closer look.', pick: true },
  { v: 'plain', name: 'Plain square (v1)', note: 'Kept as the fallback below 16 px, where a 1/6 knockout would blur.' },
  { v: 'port', name: 'Port', note: 'A notch cut out of one corner. Too much like a broken pixel or a cropped icon.' },
  { v: 'shell', name: 'Shell', note: 'A cell within a frame. Literal about isolation, but busy at small sizes. Lives on as the app-icon idea.' },
];

function Mark({ accent }: { accent: string }) {
  return (
    <Sect id="mark" n="01" title="The mark" kicker="Face-centred square">
      <Lead title="Still the square." soft="Now with the atom at its centre.">
        A platinum crystal holds one atom at the centre of every face of every cell. The mark is that face. The square stays flat,
        sharp and silent; the knockout is 1/6 of the side and sits exactly in the middle.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        <div style={{ background: 'var(--paper)', color: 'var(--ink)', display: 'grid', placeItems: 'center', minHeight: 380 }}>
          <PtMark size={168} />
        </div>
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 380, color: 'var(--paper)' }}>
          <PtMark size={168} />
        </div>
        <div style={{ padding: 28, minHeight: 380, position: 'relative', ['--accent' as string]: accent }}>
          <span className="fig" style={{ top: 12, left: 14 }}>Construction</span>
          <MarkConstruction />
        </div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: '1fr', borderTop: 0 }}>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 36, padding: '28px 24px', flexWrap: 'wrap', color: 'var(--paper)' }}>
          {[96, 64, 48, 32, 24, 16, 12].map((s) => (
            <div key={s} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
              <PtMark size={s} />
              <span className="mono" style={{ fontSize: 10, color: s < 16 ? accent : 'var(--mute)' }}>{s}px{s < 16 ? ' · plain' : ''}</span>
            </div>
          ))}
          <p style={{ margin: '0 0 0 auto', fontSize: 13, color: 'var(--dim)', maxWidth: 360, lineHeight: 1.6 }}>
            Size ladder. At 12 px and below the mark draws as the plain square, automatically. Favicons use the plain square.
          </p>
        </div>
      </div>
      <div className="label" style={{ margin: '36px 0 12px' }}>Explored</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
        {MARK_ALTS.map((m) => (
          <div key={m.v} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ height: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)', border: m.pick ? `1px solid ${accent}` : '1px solid var(--hair)' }}>
              <PtMark size={64} variant={m.v} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 15, color: 'var(--paper)' }}>{m.name}</span>
              {m.pick && <span className="tag tag-accent" style={{ ['--accent' as string]: accent }}>Chosen</span>}
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--dim)' }}>{m.note}</p>
          </div>
        ))}
      </div>
    </Sect>
  );
}

const FACES = [
  { id: 'michroma', name: 'Michroma', css: 'var(--font-michroma)', track: '0.16em', note: 'Chosen. Wide, machined, engineered: it reads like a stamp on an ingot. Square counters echo the mark.', pick: true },
  { id: 'jbm', name: 'JetBrains Mono (v1)', css: 'var(--font-jetbrains)', track: '0.22em', note: 'Honest, but it is a code font: the wordmark disappeared into our own UI labels.' },
  { id: 'sync', name: 'Syncopate', css: 'var(--font-syncopate)', track: '0.12em', note: 'Wide too, but its round O and M feel like a 2010 startup.' },
  { id: 'unb', name: 'Unbounded', css: 'var(--font-unbounded)', track: '0.04em', note: 'Strong, but soft and bubbly. Platinum is cold metal.' },
];

const SUBS = ['Sandboxes', 'Volumes', 'Inference', 'Research', 'Supply'];

function Wordmarks({ accent }: { accent: string }) {
  return (
    <Sect id="wordmark" n="02" title="The wordmark" kicker="Michroma + Instrument Serif">
      <Lead title="A new face for the name." soft="Wide like a hallmark stamped into metal.">
        PLATINUM is set in Michroma, tracked +160, always uppercase. Product and editorial names follow in Instrument Serif italic:
        the one warm, human note in a cold system.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        <div style={{ minHeight: 280, display: 'grid', placeItems: 'center', background: 'var(--paper)', color: 'var(--ink)' }}><Wordmark size={34} /></div>
        <div style={{ minHeight: 280, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}><Wordmark size={34} /></div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 380px), 1fr))', borderTop: 0 }}>
        {SUBS.map((s) => (
          <div key={s} style={{ minHeight: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}><Wordmark size={14} suffix={s} /></div>
        ))}
        <div style={{ minHeight: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 14 }}>
            <span className="wide" style={{ fontSize: 14, letterSpacing: '0.16em' }}>PLATINUM</span>
            <span style={{ width: 1, height: 22, background: 'var(--hair-2)' }} />
            <span className="mono" style={{ fontSize: 13, color: 'var(--dim)' }}>× PARTNER</span>
          </span>
        </div>
      </div>
      <div className="label" style={{ margin: '36px 0 12px' }}>Typefaces considered</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {FACES.map((f) => (
          <div key={f.id} style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ height: 96, display: 'flex', alignItems: 'center', gap: 16, color: 'var(--paper)', borderBottom: '1px solid var(--hair)' }}>
              <PtMark size={22} />
              <span style={{ fontFamily: f.css, fontSize: 24, letterSpacing: f.track, whiteSpace: 'nowrap' }}>PLATINUM</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--paper)', fontSize: 14 }}>{f.name}</span>
              {f.pick && <span className="tag tag-accent" style={{ ['--accent' as string]: accent }}>Chosen</span>}
            </div>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>{f.note}</p>
          </div>
        ))}
      </div>
    </Sect>
  );
}

const INKS = [
  ['Ink', '#0b0b0d', 'Canvas. 90% of every surface.'], ['Ink 2', '#111114', 'Cards, raised panels.'], ['Hairline', '#232328', 'Every frame and divider.'],
  ['Steel', '#6e6e76', 'Indices, captions.'], ['Platinum', '#a3a3ab', 'Secondary text.'], ['Bright', '#e8e8ec', 'Primary text, plates.'], ['Paper', '#f4f4f7', 'Solid buttons, light surfaces.'],
];

function Color({ accent, setAccent }: { accent: string; setAccent: (h: string) => void }) {
  return (
    <Sect id="color" n="03" title="Color" kicker="Ink, metal, one spectral line">
      <Lead title="Metal on ink." soft="Plus exactly one spectral line per surface.">
        Seven neutrals carry everything. Four spectral accents exist for imagery and live state, and a surface uses one of them, never two.
        Click an accent: the whole book re-tints.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))' }}>
        {INKS.map(([n, h, u]) => (
          <div key={n}>
            <div className="swatch" style={{ background: h }} />
            <div style={{ padding: '12px 14px' }}>
              <div style={{ fontSize: 13, color: 'var(--paper)' }}>{n}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>{h}</div>
              <div style={{ fontSize: 12, color: 'var(--mute)', marginTop: 6, lineHeight: 1.45 }}>{u}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', marginTop: 24 }}>
        {ACCENTS.map((a) => (
          <button key={a.id} onClick={() => setAccent(a.hex)} style={{ textAlign: 'left', cursor: 'pointer', border: 0, padding: 0, color: 'inherit', font: 'inherit', outline: accent === a.hex ? `1px solid ${a.hex}` : 'none', outlineOffset: -1 }}>
            <div className="plate" style={{ height: 120 }}><Plate gen="boot" seed={a.hex.length * 31 + a.id.length} accent={a.hex} animate={false} /></div>
            <div style={{ padding: '12px 14px', borderTop: `2px solid ${a.hex}` }}>
              <div style={{ fontSize: 13, color: 'var(--paper)' }}>{a.name}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>{a.hex}</div>
              <div style={{ fontSize: 12, color: 'var(--mute)', marginTop: 6 }}>{a.use}</div>
            </div>
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', height: 14, marginTop: 24, border: '1px solid var(--hair)' }}>
        <div style={{ flex: 90, background: '#0b0b0d' }} /><div style={{ flex: 8, background: '#a3a3ab' }} /><div style={{ flex: 2, background: accent }} />
      </div>
      <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--mute)', marginTop: 8 }}>
        <span>90 ink</span><span>8 metal · 2 accent</span>
      </div>
    </Sect>
  );
}

const TYPES = [
  { role: 'Wordmark & stamps', face: 'Michroma 400', css: 'var(--wide)', sample: 'PLATINUM', size: 30, ls: '0.16em', note: 'The name, hallmarks, poster headlines. Uppercase only. Never in running text.' },
  { role: 'Headlines & body', face: 'Inter 400 / 500', css: 'var(--sans)', sample: 'Isolation, by design.', size: 40, ls: '-0.025em', note: 'Everything people read. Tight tracking at display sizes, never bold above 500.' },
  { role: 'Interface & covers', face: 'JetBrains Mono 400 / 600', css: 'var(--mono)', sample: 'SANDBOXES 01 · 400 MS', size: 22, ls: '0.04em', note: 'Labels, indices, buttons, code, and the big titles on cover images.' },
  { role: 'Editorial accent', face: 'Instrument Serif Italic', css: 'var(--serif)', sample: 'by design.', size: 44, ls: '-0.01em', italic: true, note: 'One phrase per page, at most. Sub-brand suffixes. The human note.' },
];

function Type() {
  return (
    <Sect id="type" n="04" title="Typography" kicker="Four faces, four jobs">
      <Lead title="A stamp, a voice, a readout and a signature." />
      <div className="cells" style={{ gridTemplateColumns: '1fr' }}>
        {TYPES.map((t) => (
          <div key={t.role} className="bb-type-row" style={{ display: 'grid', gridTemplateColumns: '220px 1fr 280px', gap: 24, alignItems: 'center', padding: '28px 24px' }}>
            <div>
              <div className="label label-dim" style={{ fontSize: 10 }}>{t.role}</div>
              <div style={{ fontSize: 13, color: 'var(--fg)', marginTop: 6 }}>{t.face}</div>
            </div>
            <div style={{ fontFamily: t.css, fontSize: t.size, letterSpacing: t.ls, fontStyle: t.italic ? 'italic' : 'normal', color: 'var(--paper)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.sample}</div>
            <div style={{ fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>{t.note}</div>
          </div>
        ))}
      </div>
      <div className="frame" style={{ marginTop: 24, padding: '40px 28px' }}>
        <div className="label label-dim" style={{ marginBottom: 18 }}>In use</div>
        <div className="label" style={{ marginBottom: 12 }}>The sandbox cloud for agents</div>
        <div className="h-display" style={{ fontSize: 'clamp(34px, 5vw, 64px)' }}>Isolate everything, <span className="serif" style={{ color: 'var(--dim)' }}>by design.</span></div>
        <p className="lede" style={{ marginTop: 16 }}>MicroVMs that boot in 400 ms, stop and resume at any time, and bill by the second.</p>
        <div className="code" style={{ marginTop: 18 }}><span className="p">$</span> npm i -g @platinum-dev/cli</div>
      </div>
      <style>{`@media (max-width: 900px){ .bb .bb-type-row{grid-template-columns:1fr!important; gap:12px!important} }`}</style>
    </Sect>
  );
}

function Interface({ accent }: { accent: string }) {
  return (
    <Sect id="interface" n="05" title="Interface kit" kicker="Hairline · square · indexed">
      <Lead title="The parts every surface is built from." soft="Square corners, 1 px frames, numbered everything." />
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))', ['--accent' as string]: accent }}>
        <div style={{ padding: 24 }}>
          <div className="label label-dim" style={{ marginBottom: 16 }}>Indexed navigation</div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <span className="tab" data-on="1"><span>Sandboxes</span><span className="ix">01</span></span>
            <span className="tab"><span>Volumes</span><span className="ix">02</span></span>
            <span className="tab"><span>Inference</span><span className="ix">03</span></span>
            <span className="tab"><span>Research</span><span className="ix">04</span></span>
          </div>
          <div style={{ display: 'flex', gap: 20, marginTop: 20, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="navlink">Docs</span><span className="navlink">Blog</span><span className="navlink">Careers<span className="count">12</span></span>
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <div className="label label-dim" style={{ marginBottom: 16 }}>Buttons</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <span className="btn btn-solid">Start building <span className="chev">›</span></span>
            <span className="btn btn-ghost">Book a call</span>
            <span className="btn btn-line">Log in</span>
            <span className="btn btn-accent">Live</span>
          </div>
          <div className="label label-dim" style={{ margin: '22px 0 12px' }}>Tags & meta</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="tag">Research</span><span className="tag">Engineering</span><span className="tag tag-accent">Running</span>
            <span className="meta" style={{ marginLeft: 8 }}>Oct 21st, 2026</span>
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <div className="label label-dim" style={{ marginBottom: 16 }}>Numbered feature</div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'baseline' }}>
            <span className="mono" style={{ color: 'var(--mute)', fontSize: 14 }}>01</span>
            <span style={{ fontSize: 20, color: 'var(--paper)' }}>Cold start</span>
          </div>
          <p style={{ fontSize: 15, color: 'var(--dim)', margin: '8px 0 14px' }}>A fresh microVM in 400 ms, from any template.</p>
          {['Cloud Hypervisor microVMs', 'Restored from a warm snapshot', 'Per-second billing from boot'].map((s, i) => (
            <div key={s} style={{ display: 'flex', gap: 14, fontSize: 13, padding: '7px 0', borderTop: '1px solid var(--hair)', color: 'var(--fg)' }}>
              <span className="mono" style={{ color: 'var(--mute)' }}>1.{i + 1}</span>{s}
            </div>
          ))}
        </div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
        {([['streaks', 'Research', 'Oct 21st, 2026', 'A stranded host fences its old data mount instead of paging forever'], ['circuit', 'Engineering', 'Oct 20th, 2026', 'Secrets a running sandbox can trust: the per-sandbox egress CA'], ['ridges', 'Announcements', 'Oct 19th, 2026', 'Every inference request recorded, billed like every other meter']] as const).map(([g, tag, date, title], i) => (
          <article key={title} className="card" style={{ border: 0 }}>
            <div className="plate" style={{ aspectRatio: '16/9' }}>
              <Plate gen={g} seed={300 + i * 7} accent={accent} animate={false} cover={{ title: ['FENCED\nMOUNTS', 'EGRESS CA', 'METERED'][i], kicker: 'Platinum' }} />
            </div>
            <div style={{ padding: '14px 16px 20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="tag">{tag}</span><span className="meta">{date}</span></div>
              <div style={{ fontSize: 15, color: 'var(--paper)', marginTop: 12, lineHeight: 1.4 }}>{title}</div>
            </div>
          </article>
        ))}
      </div>
    </Sect>
  );
}

function Imagery({ accent }: { accent: string }) {
  return (
    <Sect id="imagery" n="06" title="Imagery" kicker="Eight generative plates">
      <Lead title="Every picture is a measurement." soft="Eight plates, drawn by code, seeded and repeatable.">
        No stock photos, no 3D blobs. Each plate is a small program in <span className="mono" style={{ fontSize: 14 }}>_kit/gen.ts</span>:
        the same generator, seed and accent always draw the same picture. Plates sit on ink, in platinum white, with one accent at most.
        Download any of them at 2400 × 1350.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))' }}>
        {GEN_IDS.map((g, i) => (
          <div key={g} style={{ position: 'relative' }}>
            <FigPlate gen={g} seed={78 + i * 11} accent={accent} h={280} />
            <button className="btn btn-ghost" style={{ position: 'absolute', top: 8, right: 8, height: 24, fontSize: 10 }}
              onClick={() => exportPng({ gen: g, seed: 78 + i * 11, accent, title: '', plain: true, t: 3 }, 2400, 1350, `platinum-plate-${g}.png`)}>
              PNG ↓
            </button>
          </div>
        ))}
      </div>
      <div className="label" style={{ margin: '40px 0 12px' }}>Photography direction</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {[
          { g: 'dither' as GenId, t: 'The cube in the landscape', d: 'A single matte platinum cube, two metres tall, alone in a vast real place: a salt flat at dawn, a flooded quarry, a glacier. One thin seam of accent light. Shot wide, natural light, heavy atmosphere.' },
          { g: 'contour' as GenId, t: 'Specimen trays', d: 'Overhead, flat-lit lab photography: ingots, wafers, crystal samples on black felt with paper labels and rulers. Every frame is evidence.' },
          { g: 'streaks' as GenId, t: 'Machine halls', d: 'Data halls and cable trays shot like cathedrals: symmetrical, long lens, no people, cold light. Then dithered or duotoned into the plate system.' },
        ].map((p, i) => (
          <div key={p.t}>
            <div className="plate" style={{ height: 200 }}><span className="fig">Ref. {i + 1}</span><Plate gen={p.g} seed={500 + i} accent={accent} animate={false} /></div>
            <div style={{ padding: 18 }}>
              <div style={{ color: 'var(--paper)', fontSize: 15 }}>{p.t}</div>
              <p style={{ fontSize: 13, color: 'var(--dim)', lineHeight: 1.6, margin: '8px 0 0' }}>{p.d}</p>
            </div>
          </div>
        ))}
      </div>
    </Sect>
  );
}

const POSTERS = [
  { gen: 'lattice' as GenId, seed: 78, head: 'ISOLATION,\nBY DESIGN.', sub: 'One cell, repeated. Sealed, identical, measured.', series: 'Specimen series / 01' },
  { gen: 'boot' as GenId, seed: 400, head: '400 MS.', sub: 'From nothing to a running computer. Every time.', series: 'Specimen series / 02' },
  { gen: 'globe' as GenId, seed: 7, head: 'THE ELEMENT\nOF COMPUTE.', sub: 'Pt · 78 · 195.084 · face-centred cubic.', series: 'Specimen series / 03' },
];

function Posters({ accent }: { accent: string }) {
  return (
    <Sect id="applications" n="07" title="Posters" kicker="A-series · print at A2 / A3">
      <Lead title="Wall-sized plates." soft="For the office, events, and the ambient display." />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 24 }}>
        {POSTERS.map((p, i) => (
          <div key={p.head} style={{ aspectRatio: '1 / 1.414', position: 'relative', border: '1px solid var(--hair)', background: 'var(--ink)', overflow: 'hidden' }}>
            <div className="plate" style={{ position: 'absolute', left: '6%', right: '6%', top: '9%', height: '50%' }}>
              <Plate gen={p.gen} seed={p.seed} accent={accent} />
            </div>
            <span className="corner-tick tl" /><span className="corner-tick tr" /><span className="corner-tick bl" /><span className="corner-tick br" />
            <div className="mono" style={{ position: 'absolute', top: '4%', left: '6%', right: '6%', display: 'flex', justifyContent: 'space-between', fontSize: 9, letterSpacing: '0.12em', color: 'var(--mute)', textTransform: 'uppercase' }}>
              <span>{p.series}</span><span style={{ color: 'var(--paper)' }}><PtMark size={14} /></span>
            </div>
            <div style={{ position: 'absolute', left: '6%', right: '6%', bottom: '8%' }}>
              <div className="wide" style={{ fontSize: 'clamp(20px, 2.6vw, 34px)', lineHeight: 1.12, color: 'var(--paper)', whiteSpace: 'pre-line', letterSpacing: '0.02em' }}>{p.head}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 14, textTransform: 'uppercase', letterSpacing: '0.06em' }}>{p.sub}</div>
              <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: 'var(--mute)', marginTop: 18, paddingTop: 8, borderTop: '1px solid var(--hair)', letterSpacing: '0.1em' }}>
                <span>PLATINUM.DEV</span><span>0{i + 1} / 03</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Sect>
  );
}

function SupplyTeaser({ accent }: { accent: string }) {
  return (
    <Sect id="supply" n="08" title="Supply" kicker="Merchandise">
      <a href="/brand/supply" className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', marginTop: 40 }}>
        <div style={{ padding: 32, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 320 }}>
          <div style={{ color: 'var(--paper)' }}><Wordmark size={18} suffix="Supply" /></div>
          <div>
            <p className="lede" style={{ marginBottom: 20 }}>Washed-black garments printed with plates, specimen labels and the face-centred square. Research collage hoodie, the Isolation Stack tee, a field notebook.</p>
            <span className="btn btn-solid">Enter Supply <span className="chev">›</span></span>
          </div>
        </div>
        <div className="plate" style={{ minHeight: 320 }}><Plate gen="circuit" seed={21} accent={accent} /></div>
      </a>
    </Sect>
  );
}

const VOICE = [
  ['Measured, not hyped.', '"Boots in 400 ms."', '"Blazing-fast, next-gen sandboxes."'],
  ['Name the mechanism.', '"Each sandbox is a microVM with its own kernel."', '"Enterprise-grade security."'],
  ['Short declaratives.', '"Stop it. Resume it. Fork it."', '"Seamlessly manage the lifecycle of your environments."'],
  ['One serif phrase, max.', 'Isolation, by design.', 'Every heading in italics.'],
];

function Voice() {
  return (
    <Sect id="voice" n="09" title="Voice" kicker="How Platinum talks">
      <Lead title="Speak like a lab notebook." soft="Numbers first, adjectives never." />
      <div className="cells" style={{ gridTemplateColumns: '1fr' }}>
        <div className="bb-voice" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', padding: '10px 20px' }}>
          <span className="label label-dim">Rule</span><span className="label label-dim">Write</span><span className="label label-dim">Not</span>
        </div>
        {VOICE.map(([r, y, n]) => (
          <div key={r} className="bb-voice" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', padding: '18px 20px', gap: 16, fontSize: 14 }}>
            <span style={{ color: 'var(--paper)' }}>{r}</span>
            <span style={{ color: 'var(--fg)' }}>{y}</span>
            <span style={{ color: 'var(--mute)', textDecoration: 'line-through' }}>{n}</span>
          </div>
        ))}
      </div>
      <style>{`@media (max-width: 720px){ .bb .bb-voice{grid-template-columns:1fr!important; gap:4px!important} }`}</style>
    </Sect>
  );
}

const B = '/brand';
const DOWNLOADS = [
  { name: 'Wordmark, black', bg: '#f4f4f7', src: `${B}/v2/platinum-wordmark-black.svg`, files: ['platinum-wordmark-black.svg', 'platinum-wordmark-black-2400.png'] },
  { name: 'Wordmark, white', bg: '#0b0b0d', src: `${B}/v2/platinum-wordmark-white.svg`, files: ['platinum-wordmark-white.svg', 'platinum-wordmark-white-2400.png'] },
  { name: 'Mark, black', bg: '#f4f4f7', src: `${B}/v2/platinum-mark-black.svg`, files: ['platinum-mark-black.svg', 'platinum-mark-black-1024.png'] },
  { name: 'Mark, white', bg: '#0b0b0d', src: `${B}/v2/platinum-mark-white.svg`, files: ['platinum-mark-white.svg', 'platinum-mark-white-1024.png'] },
  { name: 'App icon, dark', bg: '#f4f4f7', src: `${B}/v2/platinum-app-icon-dark.svg`, files: ['platinum-app-icon-dark.svg', 'platinum-app-icon-dark-1024.png'] },
  { name: 'App icon, light', bg: '#0b0b0d', src: `${B}/v2/platinum-app-icon-light.svg`, files: ['platinum-app-icon-light.svg', 'platinum-app-icon-light-1024.png'] },
];

function Downloads() {
  return (
    <Sect id="downloads" n="10" title="Downloads" kicker="SVG + PNG">
      <Lead title="Use the files." soft="Never retype the wordmark.">
        Every file is outlined from the same geometry the components draw. Clear space is one mark-width on every side.
        Never rotate, outline, shadow, gradient or round the mark.
      </Lead>
      <a href={`${B}/v2/platinum-brand-v2.zip`} download className="btn btn-solid" style={{ marginBottom: 20 }}>Download all (.zip) <span className="chev">↓</span></a>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {DOWNLOADS.map((d) => (
          <figure key={d.name} style={{ margin: 0 }}>
            <div style={{ height: 180, display: 'grid', placeItems: 'center', background: d.bg, padding: 28 }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={d.src} alt={d.name} style={d.name.startsWith('Wordmark') ? { width: '78%', maxWidth: 320 } : { width: 72, height: 72 }} />
            </div>
            <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '10px 14px', borderTop: '1px solid var(--hair)' }}>
              <span style={{ fontSize: 13 }}>{d.name}</span>
              <span style={{ display: 'flex', gap: 6 }}>
                {d.files.map((f) => (
                  <a key={f} href={`${B}/v2/${f}`} download className="tag">{f.endsWith('.svg') ? 'SVG' : 'PNG'}</a>
                ))}
              </span>
            </figcaption>
          </figure>
        ))}
      </div>
    </Sect>
  );
}

function Footer() {
  return (
    <footer style={{ marginTop: 120, borderTop: '1px solid var(--hair)', background: '#0e0e11' }}>
      <div className="wrap" style={{ padding: '72px 16px 40px', display: 'grid', gap: 40 }}>
        <div className="dot-type" style={{ fontSize: 'clamp(48px, 9vw, 132px)' }}>Isolation,<br />by design.</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 16 }}>
          <span style={{ color: 'var(--paper)' }}><Wordmark size={11} /></span>
          <span className="meta">© 2026 Kortix · Platinum brand system v2</span>
        </div>
      </div>
    </footer>
  );
}

export default function BrandBook() {
  const [accent, setAccent] = useState<string>(ACCENTS[0].hex);
  return (
    <div className="bb" style={{ ['--accent' as string]: accent }}>
      <Header />
      <Hero accent={accent} />
      <Idea />
      <Mark accent={accent} />
      <Wordmarks accent={accent} />
      <Color accent={accent} setAccent={setAccent} />
      <Type />
      <Interface accent={accent} />
      <Imagery accent={accent} />
      <Sect id="covers" n="06.1" title="Cover studio" kicker="Blog, launch and social images">
        <Lead title="A plate with a title over it." soft="That is the whole cover system.">
          Pick a plate, a seed and an accent, type a title. Export at 1600 × 900 for the blog or 2400 × 1350 for launches.
          {' '}{GENERATORS.lattice.name} is the default; use the others to separate series.
        </Lead>
        <CoverStudio accent={accent} />
      </Sect>
      <Posters accent={accent} />
      <SupplyTeaser accent={accent} />
      <Voice />
      <Downloads />
      <Footer />
    </div>
  );
}
