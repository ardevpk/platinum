'use client';

// The Platinum brand book. One scrolling document in platinum.dev's own
// grammar (split hero, underline tabs, SCALE readouts): the idea, the mark,
// the drawn wordmark, color, type, interface, imagery, covers, posters,
// Supply, voice and downloads. Every picture is drawn live by _kit/.

import { useState } from 'react';
import Plate, { exportPng } from '../_kit/plate';
import { ACCENTS, GENERATORS, GEN_IDS, type GenId } from '../_kit/gen';
import { Letters, PtMark, Wordmark, markPath, type Cut, type MarkVariant } from '../_kit/mark';
import { CAP, CUTS, GAP, STROKE, layoutWord } from '../_kit/wordmark-geometry.mjs';
import { ElementTile, FigPlate, Lead, Sect } from './parts';
import CoverStudio from './cover-studio';
import Products, { PRODUCTS } from './products';

const VIOLET = ACCENTS[0].hex;

const LINKS = [['mark', 'Mark'], ['wordmark', 'Wordmark'], ['type', 'Type'], ['imagery', 'Imagery'], ['supply', 'Supply']];

function Header() {
  return (
    <header style={{ position: 'sticky', top: 0, zIndex: 20, background: 'var(--ink)', borderBottom: '1px solid var(--hair)' }}>
      <a href="#inference" className="bb-annc mono" style={{ display: 'block', textAlign: 'center', fontSize: 12, padding: '8px 16px', borderBottom: '1px solid var(--hair)', color: 'var(--fg)', background: '#101013' }}>
        Platinum Inference: open models through one OpenAI-compatible API, next to your sandboxes <span style={{ color: 'var(--mute)' }}>↗</span>
      </a>
      <div className="wrap" style={{ display: 'flex', alignItems: 'center', gap: 22, height: 56 }}>
        <a href="/brand" style={{ color: 'var(--paper)', flexShrink: 0 }}><Wordmark size={12} suffix="brand" /></a>
        <nav className="bb-tabs" style={{ display: 'flex', gap: 4, marginLeft: 10 }}>
          {PRODUCTS.map((p) => <a key={p.id} href={`#${p.id}`} className="tab"><span>{p.name}</span><span className="ix">{p.ix}</span></a>)}
          <a href="#idea" className="tab"><span>Brand</span><span className="ix">04</span></a>
        </nav>
        <nav className="bb-links" style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 20 }}>
          {LINKS.map(([id, l]) => <a key={id} href={`#${id}`} className="navlink">{l}</a>)}
          <a href="/brand/explorations" className="navlink">Explorations<span className="count">5</span></a>
        </nav>
        <a href="#downloads" className="btn btn-solid bb-dl">Downloads <span className="chev">›</span></a>
      </div>
      <style>{`@media (max-width: 1240px){ .bb .bb-links{display:none!important} .bb .bb-dl{margin-left:auto} } @media (max-width: 860px){ .bb .bb-tabs{display:none!important} .bb .bb-annc{font-size:11px!important} }`}</style>
    </header>
  );
}

function Hero({ accent }: { accent: string }) {
  return (
    <section className="bb-hero" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 6fr)', borderBottom: '1px solid var(--hair)', minHeight: 'min(88vh, 860px)' }}>
      <div className="plate" style={{ position: 'relative', minHeight: 420, borderRight: '1px solid var(--hair)' }}>
        <Plate gen="satellite" seed={78} accent={accent} />
        <div className="hud" style={{ position: 'absolute', top: 20, right: 24, textAlign: 'right', zIndex: 2 }}>
          Scale<br /><span className="doto" style={{ fontSize: 22, color: 'var(--paper)' }}>1.0 m</span>
        </div>
        <div style={{ position: 'absolute', left: 28, right: 28, bottom: 26, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, zIndex: 2 }}>
          <a href="#idea" className="cta-quiet">Read the system <span aria-hidden>→</span></a>
          <span className="mono" style={{ fontSize: 14, color: 'var(--fg)' }}>Isolation, by design.</span>
        </div>
      </div>
      <div style={{ padding: 'clamp(28px, 5vw, 72px)', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
        <div className="hud" style={{ paddingBottom: 14, borderBottom: '1px solid var(--hair)', marginBottom: 32 }}>Brand · v2 · October 2026</div>
        <h1 className="h-mono" style={{ fontSize: 'clamp(36px, 4.6vw, 64px)', margin: 0 }}>The Platinum brand.</h1>
        <p className="lede" style={{ marginTop: 20 }}>
          A compute unit in orbit, and the metal it is named after. How Platinum looks, sounds and draws — from the mark
          on a favicon to a hoodie — in one document, with every file to download.
        </p>
        <div className="cells" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', marginTop: 36 }}>
          {[['00', 'From orbit to atom', '#idea'], ['01', 'The face-centred mark', '#mark'], ['02', 'A drawn wordmark', '#wordmark'], ['04', 'Doto, the readout face', '#type'], ['06', 'Twelve plates, a cover studio', '#imagery'], ['08', 'Supply', '#supply']].map(([n, t, href]) => (
            <a key={n} href={href} style={{ display: 'flex', gap: 14, padding: '14px 16px', fontSize: 13, color: 'var(--fg)' }}>
              <span className="mono" style={{ color: 'var(--mute)' }}>{n}</span>{t}
            </a>
          ))}
        </div>
      </div>
      <style>{`@media (max-width: 900px){ .bb .bb-hero{grid-template-columns:1fr!important} }`}</style>
    </section>
  );
}

const IDEA = [
  { n: '1', t: 'The compute unit', d: 'Every sandbox is a sealed machine: its own kernel, its own disk, its own network. We draw it as hardware — a CAD-wireframe satellite — because that is what an agent actually gets.' },
  { n: '2', t: 'The fleet', d: 'Agents work in swarms: one agent, one box, thousands at once, none touching. Fleets in orbit are how we draw scale, forks and parallel runs.' },
  { n: '3', t: 'The element', d: 'At the far end of the zoom is platinum itself: noble, dense, unreactive. Isolation is a property of the material, all the way down.' },
];

const STRIP: { g: GenId; seed: number }[] = [{ g: 'rocket', seed: 2 }, { g: 'satellite', seed: 78 }, { g: 'swarm', seed: 9 }, { g: 'lattice', seed: 78 }, { g: 'boot', seed: 400 }];

function Idea({ accent }: { accent: string }) {
  return (
    <Sect id="idea" n="00" title="The idea" kicker="From orbit to atom">
      <Lead title="From orbit to atom." soft="The homepage zooms from a compute unit in orbit to a single platinum atom. The brand lives along that line." />
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))' }}>
        {STRIP.map(({ g, seed }) => (
          <div key={g}><FigPlate gen={g} seed={seed} accent={accent} h={240} caption={false} /><div className="hud" style={{ padding: '10px 12px', borderTop: '1px solid var(--hair)' }}>{GENERATORS[g].name}</div></div>
        ))}
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', borderTop: 0 }}>
        {IDEA.map((i) => (
          <div key={i.n} style={{ padding: 24, minHeight: 200, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <span className="doto" style={{ fontSize: 26, color: accent }}>0{i.n}</span>
            <div className="mono" style={{ fontSize: 17, color: 'var(--paper)' }}>{i.t}</div>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--dim)' }}>{i.d}</p>
          </div>
        ))}
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))', borderTop: 0 }}>
        {[['Boot', '400 ms'], ['Billing', 'per second'], ['Isolation', 'microVM'], ['Element', 'Pt 78'], ['Lattice', '3.92 Å'], ['Melting point', '1768 °C']].map(([k, v]) => (
          <div key={k} style={{ padding: '16px 18px' }}>
            <div className="hud" style={{ color: 'var(--mute)' }}>{k}</div>
            <div className="doto" style={{ fontSize: 24, color: 'var(--paper)', marginTop: 8 }}>{v}</div>
          </div>
        ))}
      </div>
    </Sect>
  );
}

function MarkConstruction() {
  const u = 12;
  return (
    <svg viewBox={`-${u * 4} -${u * 4} ${u * 32} ${u * 33}`} style={{ width: '100%', height: '100%' }}>
      {Array.from({ length: 25 }, (_, i) => (
        <g key={i} stroke="#2c2c33" strokeWidth={0.6}>
          <line x1={i * u} y1={0} x2={i * u} y2={24 * u} /><line x1={0} y1={i * u} x2={24 * u} y2={i * u} />
        </g>
      ))}
      <path d={markPath('face')} transform={`scale(${u})`} fill="#e8e8ec" fillRule="evenodd" opacity={0.92} />
      <rect x={10 * u} y={10 * u} width={4 * u} height={4 * u} fill="none" stroke="var(--accent)" strokeWidth={1.2} />
      <line x1={0} y1={-u * 1.5} x2={24 * u} y2={-u * 1.5} stroke="#86868d" strokeWidth={0.8} />
      <text x={12 * u} y={-u * 2} fill="#a3a3ab" fontSize={10} textAnchor="middle" fontFamily="var(--mono)">24 u</text>
      <line x1={10 * u} y1={25.5 * u} x2={14 * u} y2={25.5 * u} stroke="var(--accent)" strokeWidth={0.8} />
      <text x={12 * u} y={27.4 * u} fill="var(--accent)" fontSize={10} textAnchor="middle" fontFamily="var(--mono)">4 u · 1/6 · the face atom</text>
      {[[0, 0], [24, 0], [0, 24], [24, 24]].map(([x, y]) => <circle key={`${x}${y}`} cx={x * u} cy={y * u} r={4} fill="none" stroke="var(--accent)" strokeWidth={1} />)}
    </svg>
  );
}

const MARK_ALTS: { v: MarkVariant; name: string; note: string; pick?: boolean }[] = [
  { v: 'face', name: 'Face-centred', note: 'Chosen. The face of a platinum unit cell, its centre atom knocked out. A plain square from across a room; a porthole up close.', pick: true },
  { v: 'plain', name: 'Plain square (v1)', note: 'Kept as the fallback below 16 px, where a 1/6 knockout would blur.' },
  { v: 'port', name: 'Port', note: 'A notch cut from one corner. Reads as a broken pixel.' },
  { v: 'shell', name: 'Shell', note: 'A cell within a frame. Literal about isolation, busy when small.' },
];

function Mark({ accent }: { accent: string }) {
  return (
    <Sect id="mark" n="01" title="The mark" kicker="Face-centred square">
      <Lead title="Still the square." soft="Now with an atom at its centre.">
        A platinum crystal holds one atom at the centre of every face of every cell. The mark is that face: flat, sharp, silent,
        with the centre knocked out at 1/6 of the side. On the compute unit it is the porthole; in the wordmark it sits inside the A.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        <div style={{ background: 'var(--paper)', color: 'var(--ink)', display: 'grid', placeItems: 'center', minHeight: 360 }}><PtMark size={160} /></div>
        <div className="plate" style={{ minHeight: 360 }}>
          <Plate gen="grain" seed={3} accent={accent} animate={false} />
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}><PtMark size={160} /></div>
        </div>
        <div style={{ padding: 28, minHeight: 360, position: 'relative', ['--accent' as string]: accent }}>
          <span className="hud" style={{ position: 'absolute', top: 14, left: 16 }}>Construction</span>
          <MarkConstruction />
        </div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: '1fr', borderTop: 0 }}>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 32, padding: '28px 24px', flexWrap: 'wrap', color: 'var(--paper)' }}>
          {[96, 64, 48, 32, 24, 16, 12].map((s) => (
            <div key={s} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
              <PtMark size={s} />
              <span className="mono" style={{ fontSize: 10, color: s < 16 ? accent : 'var(--mute)' }}>{s}px{s < 16 ? ' · plain' : ''}</span>
            </div>
          ))}
          <p style={{ margin: '0 0 0 auto', fontSize: 13, color: 'var(--dim)', maxWidth: 340, lineHeight: 1.6 }}>
            At 12 px and below the mark draws as the plain square, automatically. Favicons use the plain square.
          </p>
        </div>
      </div>
      <div className="hud" style={{ margin: '36px 0 12px' }}>Explored</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
        {MARK_ALTS.map((m) => (
          <div key={m.v} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ height: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)', border: m.pick ? `1px solid ${accent}` : '1px solid var(--hair)' }}>
              <PtMark size={64} variant={m.v} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="mono" style={{ fontSize: 14, color: 'var(--paper)' }}>{m.name}</span>
              {m.pick && <span className="tag tag-accent" style={{ ['--accent' as string]: accent }}>Chosen</span>}
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--dim)' }}>{m.note}</p>
          </div>
        ))}
      </div>
    </Sect>
  );
}

/** The word on its construction grid: cap box, stroke, gap, the A's atom. */
function WordConstruction({ accent }: { accent: string }) {
  const { strokes, rects, width } = layoutWord('PLATINUM');
  const pad = 40;
  return (
    <svg viewBox={`${-pad} ${-pad} ${width + pad * 2} ${CAP + pad * 2.2}`} style={{ width: '100%', display: 'block' }}>
      {[0, CAP].map((y) => <line key={y} x1={-pad} x2={width + pad} y1={y} y2={y} stroke="#34343b" strokeWidth={0.8} />)}
      {strokes.map((s, i) => <line key={i} x1={s.x} x2={s.x} y1={-pad * 0.6} y2={CAP + pad * 0.6} stroke="#26262c" strokeWidth={0.8} />)}
      <svg x={0} y={0} width={width} height={CAP} viewBox={`0 0 ${width} ${CAP}`} overflow="hidden">
        <g fill="none" stroke="#e8e8ec" strokeWidth={STROKE} strokeLinejoin="miter" strokeMiterlimit={10}>
          {strokes.map((s, i) => <path key={i} transform={`translate(${s.x} 0)`} d={s.d} />)}
        </g>
        <g fill="none" stroke={accent} strokeWidth={0.8}>
          {strokes.map((s, i) => <path key={i} transform={`translate(${s.x} 0)`} d={s.d} />)}
        </g>
        {rects.map(([x, y, w, h], i) => <rect key={i} x={x} y={y} width={w} height={h} fill={accent} />)}
      </svg>
      <text x={-8} y={CAP / 2 + 4} fill="#86868d" fontSize={11} textAnchor="end" fontFamily="var(--mono)">{CAP} u</text>
      <text x={strokes[2].x + 46} y={CAP + 26} fill={accent} fontSize={11} textAnchor="middle" fontFamily="var(--mono)">the atom, not a crossbar</text>
      <text x={strokes[0].x + 5} y={-14} fill="#86868d" fontSize={11} textAnchor="middle" fontFamily="var(--mono)">stroke {STROKE} u</text>
      <text x={strokes[1].x - GAP / 2} y={CAP + 26} fill="#86868d" fontSize={11} textAnchor="middle" fontFamily="var(--mono)">gap {GAP} u</text>
    </svg>
  );
}

const FACES = [
  { id: 'drawn', name: 'Drawn (chosen)', note: 'One 10-unit line on a 100-unit cap. Wide like Syncopate, light like Unbounded Light, and nobody else can set it: the A carries our atom.', pick: true },
  { id: 'sync', name: 'Syncopate 400', css: 'var(--font-syncopate)', track: '0.14em', note: 'The closest typeface: wide, light, technical. But it is a font — anyone can type it.' },
  { id: 'unb', name: 'Unbounded 300', css: 'var(--font-unbounded)', track: '0.06em', note: 'Lovely geometry; still soft and a touch heavy for a metal.' },
  { id: 'mic', name: 'Michroma', css: 'var(--font-michroma)', track: '0.16em', note: 'Machined, but everywhere in tech branding already.' },
  { id: 'jbm', name: 'JetBrains Mono (v1)', css: 'var(--font-jetbrains)', track: '0.22em', note: 'Honest, but the name vanished into our own UI labels.' },
];

const SUBS = ['sandboxes', 'volumes', 'inference', 'research', 'supply'];

const CUT_NOTES: Record<Cut, string> = {
  drawn: '10 u stroke, mitre joins, 25 u turns. Engineered and light; the default everywhere.',
  orbit: '12 u stroke, round joins, wider bowls and a soft apex. Unbounded’s warmth, still a drawing.',
  wide: '8 u stroke, letters a fifth wider, open tracking. Syncopate’s stance for posters and merch.',
  hairline: '6 u stroke on the drawn skeleton, tracked out. For large sizes and metal stamping only.',
};

function Wordmarks({ accent }: { accent: string }) {
  return (
    <Sect id="wordmark" n="02" title="The wordmark" kicker="Drawn, not typeset">
      <Lead title="Drawn, not typeset." soft="A light, wide monoline with our atom in the A.">
        PLATINUM is drawn on a 100-unit cap height with one 10-unit stroke, square ends and 25-unit turns. The A drops its crossbar
        and carries the mark&apos;s atom instead. Product names follow in Doto, the readout face, always lowercase.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        <div style={{ minHeight: 260, display: 'grid', placeItems: 'center', background: 'var(--paper)', color: 'var(--ink)', padding: 24 }}><Wordmark size={34} /></div>
        <div className="plate" style={{ minHeight: 260 }}>
          <Plate gen="grain" seed={11} accent={accent} animate={false} />
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}><Wordmark size={34} /></div>
        </div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: '1fr', borderTop: 0 }}>
        <div style={{ padding: 'clamp(16px, 4vw, 48px)' }}><WordConstruction accent={accent} /></div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 360px), 1fr))', borderTop: 0 }}>
        {SUBS.map((s) => (
          <div key={s} style={{ minHeight: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}><Wordmark size={15} suffix={s} /></div>
        ))}
        <div style={{ minHeight: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 14 }}>
            <Letters size={15} />
            <span style={{ width: 1, height: 22, background: 'var(--hair-2)' }} />
            <span className="mono" style={{ fontSize: 13, color: 'var(--dim)' }}>× PARTNER</span>
          </span>
        </div>
      </div>
      <div className="hud" style={{ margin: '36px 0 12px' }}>Drawn cuts</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))' }}>
        {(Object.keys(CUTS) as Cut[]).map((c) => (
          <div key={c}>
            <div style={{ display: 'grid', gridTemplateRows: '1fr 1fr' }}>
              <div style={{ height: 120, display: 'grid', placeItems: 'center', background: 'var(--paper)', color: 'var(--ink)' }}><Wordmark size={20} cut={c} /></div>
              <div style={{ height: 120, display: 'grid', placeItems: 'center', color: 'var(--paper)', borderTop: '1px solid var(--hair)' }}><Wordmark size={20} cut={c} /></div>
            </div>
            <div style={{ padding: '14px 16px', borderTop: '1px solid var(--hair)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: 13, color: 'var(--paper)' }}>{CUTS[c].name}</span>
                {c === 'drawn' && <span className="tag tag-accent" style={{ ['--accent' as string]: accent }}>Chosen</span>}
              </div>
              <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>{CUT_NOTES[c]}</p>
            </div>
          </div>
        ))}
      </div>
      <div className="hud" style={{ margin: '36px 0 12px' }}>Typefaces considered</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))' }}>
        {FACES.map((f) => (
          <div key={f.id} style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ height: 90, display: 'flex', alignItems: 'center', gap: 14, color: 'var(--paper)', borderBottom: '1px solid var(--hair)', overflow: 'hidden' }}>
              <PtMark size={20} />
              {f.css ? <span style={{ fontFamily: f.css, fontSize: 21, letterSpacing: f.track, whiteSpace: 'nowrap' }}>PLATINUM</span> : <Letters size={17} />}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="mono" style={{ color: 'var(--paper)', fontSize: 13 }}>{f.name}</span>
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
  ['Ink', '#0b0b0d', 'Canvas. Most of every surface.'], ['Ink 2', '#111114', 'Cards, raised panels.'], ['Hairline', '#232328', 'Every frame and divider.'],
  ['Steel', '#6e6e76', 'Indices, HUD labels.'], ['Platinum', '#a3a3ab', 'Secondary text.'], ['Bright', '#e8e8ec', 'Primary text, line art.'], ['Paper', '#f4f4f7', 'Sign-in block, light surfaces.'],
];

function Color({ accent, setAccent }: { accent: string; setAccent: (h: string) => void }) {
  return (
    <Sect id="color" n="03" title="Color" kicker="Metal, ink and ion violet">
      <Lead title="Metal on ink, lit violet." soft="One colour, two status lights.">
        Seven neutrals carry the system. Ion violet — the grain field, the engine glow — is the only brand colour.
        Go and Abort are status lights: they mark state and never decorate.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))' }}>
        {INKS.map(([n, h, u]) => (
          <div key={n}>
            <div className="swatch" style={{ background: h }} />
            <div style={{ padding: '12px 14px' }}>
              <div className="mono" style={{ fontSize: 13, color: 'var(--paper)' }}>{n}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>{h}</div>
              <div style={{ fontSize: 12, color: 'var(--mute)', marginTop: 6, lineHeight: 1.45 }}>{u}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', marginTop: 24 }}>
        {ACCENTS.map((a) => (
          <button key={a.id} onClick={() => setAccent(a.hex)} style={{ textAlign: 'left', cursor: 'pointer', border: 0, padding: 0, color: 'inherit', font: 'inherit', outline: accent === a.hex ? `1px solid ${a.hex}` : 'none', outlineOffset: -1 }}>
            <div className="plate" style={{ height: 120 }}><Plate gen={a.id === 'violet' ? 'grain' : 'boot'} seed={a.id.length * 31} accent={a.hex} animate={false} /></div>
            <div style={{ padding: '12px 14px', borderTop: `2px solid ${a.hex}` }}>
              <div className="mono" style={{ fontSize: 13, color: 'var(--paper)' }}>{a.name}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>{a.hex}</div>
              <div style={{ fontSize: 12, color: 'var(--mute)', marginTop: 6 }}>{a.use}</div>
            </div>
          </button>
        ))}
      </div>
      <div className="hud" style={{ margin: '28px 0 12px' }}>Product lights · one per product, like a status lamp</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
        {PRODUCTS.map((p) => (
          <a key={p.id} href={`#${p.id}`} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
            <span style={{ width: 34, height: 34, background: p.light, flexShrink: 0 }} />
            <span><span className="mono" style={{ fontSize: 13, color: 'var(--paper)', display: 'block' }}>{p.name} · {p.lightName}</span><span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>{p.light}</span></span>
          </a>
        ))}
      </div>
    </Sect>
  );
}

export const PAIRINGS: { id: string; name: string; display: string; mono: string; body: string; note: string; pick?: boolean }[] = [
  { id: 'geist', name: 'Geist', display: 'Geist 400', mono: 'Geist Mono', body: 'Geist', note: 'Recommended. A calm grotesk for headlines; a mono quieter than JetBrains for every label. Reads modern, not “developer tool”.', pick: true },
  { id: 'jbm', name: 'JetBrains, tuned', display: 'JetBrains Mono 300', mono: 'JetBrains Mono', body: 'Inter', note: 'Today’s platinum.dev, optimised: Light weight, −4.5% tracking, tighter leading, ligatures off.' },
  { id: 'tight', name: 'Inter Tight', display: 'Inter Tight 400', mono: 'JetBrains Mono', body: 'Inter', note: 'A research-lab feel: compact grotesk headlines over mono labels.' },
  { id: 'plex', name: 'IBM Plex', display: 'Plex Sans 300', mono: 'Plex Mono', body: 'Plex Sans', note: 'Engineering-manual warmth; the most humane of the four.' },
];

function Type({ type, setType }: { type: string; setType: (t: string) => void }) {
  const cur = PAIRINGS.find((p) => p.id === type) ?? PAIRINGS[0];
  return (
    <Sect id="type" n="04" title="Typography" kicker="Pairings · switch live">
      <Lead title="A grotesk speaks, a mono labels." soft="Doto reads out. The name is drawn.">
        JetBrains Mono carried every headline on platinum.dev; at display sizes it reads clunky. Pick a pairing below: the whole book re-sets
        in it. Geist is the recommendation.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 250px), 1fr))' }}>
        {PAIRINGS.map((p) => (
          <button key={p.id} onClick={() => setType(p.id)} data-type={p.id} className="bb book" style={{ minHeight: 0, textAlign: 'left', cursor: 'pointer', padding: 20, border: 0, color: 'inherit', outline: type === p.id ? '1px solid var(--paper)' : 'none', outlineOffset: -1, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span className="hud" style={{ color: 'var(--mute)' }}>{p.mono}</span>
              {p.pick && <span className="tag" style={{ color: 'var(--paper)' }}>Recommended</span>}
            </div>
            <span className="h-mono" style={{ fontSize: 30 }}>Isolation, by design.</span>
            <span style={{ fontFamily: 'var(--sans)', fontSize: 14, color: 'var(--dim)', lineHeight: 1.5 }}>Small, powerful computers for AI agents.</span>
            <span className="mono" style={{ fontSize: 12, color: 'var(--fg)' }}>$ pt sandbox create -t pt-base</span>
            <span className="mono" style={{ fontSize: 13, color: 'var(--paper)', marginTop: 'auto', paddingTop: 10, borderTop: '1px solid var(--hair)' }}>{p.name}</span>
          </button>
        ))}
      </div>
      <div className="cells" style={{ gridTemplateColumns: '1fr', borderTop: 0 }}>
        {[
          ['The name', 'Drawn wordmark', <Letters key="l" size={26} />, 'Not a font. Use the component or the files; never retype it.'],
          ['Headlines', cur.display, <span key="h" className="h-mono" style={{ fontSize: 36 }}>The sandbox cloud for AI agents.</span>, 'Sentence case, tight tracking, one weight. Never bold.'],
          ['Interface & labels', cur.mono, <span key="m" className="mono" style={{ fontSize: 15, letterSpacing: '0.04em', textTransform: 'uppercase' }}>Sandboxes 01 · Start building ›</span>, 'Tabs, buttons, code, HUD labels, cover titles.'],
          ['Body', cur.body, <span key="b" style={{ fontFamily: 'var(--sans)', fontSize: 18 }}>They boot in 400 ms and bill by the second.</span>, 'Everything people read at length.'],
          ['Readouts', 'Doto 700, rounded', <span key="d" className="doto" style={{ fontSize: 40 }}>400 ms · 1.0 m</span>, 'Numbers, SCALE values, product suffixes. Never below 18 px.'],
        ].map(([role, face, sample, note]) => (
          <div key={role as string} className="bb-type-row" style={{ display: 'grid', gridTemplateColumns: '200px 1fr 260px', gap: 24, alignItems: 'center', padding: '24px' }}>
            <div>
              <div className="hud" style={{ color: 'var(--mute)' }}>{role}</div>
              <div className="mono" style={{ fontSize: 13, color: 'var(--fg)', marginTop: 6 }}>{face}</div>
            </div>
            <div style={{ color: 'var(--paper)', overflow: 'hidden', whiteSpace: 'nowrap' }}>{sample}</div>
            <div style={{ fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>{note}</div>
          </div>
        ))}
      </div>
      <p className="hud" style={{ marginTop: 14, color: 'var(--mute)' }}>Now setting: {cur.name} — {cur.note}</p>
      <style>{`@media (max-width: 900px){ .bb .bb-type-row{grid-template-columns:1fr!important; gap:12px!important} }`}</style>
    </Sect>
  );
}

function Interface({ accent }: { accent: string }) {
  return (
    <Sect id="interface" n="05" title="Interface" kicker="platinum.dev grammar">
      <Lead title="The parts every surface is built from." soft="Square, hairline, underlined, read out." />
      <div className="cells" style={{ gridTemplateColumns: '1fr' }}>
        <div style={{ display: 'flex', alignItems: 'stretch', overflowX: 'auto' }}>
          <div className="ptabs" style={{ flex: 1 }}>
            {['Readme', 'Sandboxes', 'Volumes', 'Inference', 'Pricing', 'Docs'].map((t, i) => <span key={t} className="ptab" data-on={i === 0 ? '1' : '0'}>{t}</span>)}
          </div>
          <span className="cta-block">Sign in <span aria-hidden>→</span></span>
        </div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', borderTop: 0, ['--accent' as string]: accent }}>
        <div style={{ padding: 24 }}>
          <div className="hud" style={{ marginBottom: 16, color: 'var(--mute)' }}>Actions</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="btn btn-solid">Create sandbox <span className="chev">→</span></span>
            <span className="btn btn-line">Read the docs</span>
          </div>
          <div style={{ marginTop: 20 }}><span className="cta-quiet">Get started <span aria-hidden>→</span></span></div>
          <div className="hud" style={{ margin: '24px 0 12px', color: 'var(--mute)' }}>State</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <span className="tag" style={{ color: '#4dff9a' }}>● running</span><span className="tag">○ paused</span><span className="tag">◌ archived</span><span className="tag" style={{ color: '#ff5b35' }}>● failed</span>
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <div className="hud" style={{ marginBottom: 16, color: 'var(--mute)' }}>Readouts</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
            {[['Scale', '1.0 m'], ['Boot', '400 ms'], ['Fleet', '1,024'], ['Billed', '00:03:12']].map(([k, v]) => (
              <div key={k}><div className="hud">{k}</div><div className="doto" style={{ fontSize: 28, color: 'var(--paper)', marginTop: 6 }}>{v}</div></div>
            ))}
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <div className="hud" style={{ marginBottom: 16, color: 'var(--mute)' }}>Feature</div>
          <div className="mono" style={{ fontSize: 18, color: 'var(--paper)' }}>Snapshot &amp; fork</div>
          <p style={{ fontSize: 14, color: 'var(--dim)', margin: '8px 0 14px', lineHeight: 1.55 }}>Freeze one sandbox and fork it into hundreds of identical runs.</p>
          {['pt sandbox snapshot <id>', 'pt sandbox fork <id>'].map((s) => (
            <div key={s} className="code" style={{ padding: '7px 0', borderTop: '1px solid var(--hair)' }}><span className="p">$</span> {s}</div>
          ))}
        </div>
      </div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
        {([['satellite', 'Engineering', 'Oct 21, 2026', 'A stranded host fences its old data mount'], ['swarm', 'Sandboxes', 'Oct 20, 2026', 'A secret bound to a sandbox, trusted by what it runs'], ['rocket', 'Inference', 'Oct 19, 2026', 'Every inference request, recorded and metered']] as const).map(([g, tag, date, title], i) => (
          <article key={title} className="card" style={{ border: 0 }}>
            <div className="plate" style={{ aspectRatio: '16/9' }}>
              <Plate gen={g} seed={300 + i * 7} accent={accent} animate={false} cover={{ title: ['Fenced mounts', 'Bound secrets', 'Metered tokens'][i], kicker: tag }} />
            </div>
            <div style={{ padding: '14px 16px 20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="hud">{tag}</span><span className="hud" style={{ color: 'var(--mute)' }}>{date}</span></div>
              <div className="mono" style={{ fontSize: 14, color: 'var(--paper)', marginTop: 12, lineHeight: 1.45 }}>{title}</div>
            </div>
          </article>
        ))}
      </div>
    </Sect>
  );
}

function Imagery({ accent }: { accent: string }) {
  return (
    <Sect id="imagery" n="06" title="Imagery" kicker="Twelve plates">
      <Lead title="Hardware in orbit, drawn in code." soft="Every plate is seeded, repeatable, and carries its scale.">
        The first four are our subject: the compute unit, the launch, the fleet, the grain field they float on. The rest are
        supporting textures. Platinum line art on ink, violet at most. Download any plate at 2400 × 1350.
      </Lead>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))' }}>
        {GEN_IDS.map((g, i) => (
          <div key={g} style={{ position: 'relative' }}>
            <FigPlate gen={g} seed={78 + i * 11} accent={accent} h={i < 4 ? 340 : 240} />
            <button className="btn btn-ghost" style={{ position: 'absolute', top: 10, left: 10, height: 24, fontSize: 10, zIndex: 3 }}
              onClick={() => exportPng({ gen: g, seed: 78 + i * 11, accent, title: '', plain: true, t: 3 }, 2400, 1350, `platinum-plate-${g}.png`)}>
              PNG ↓
            </button>
          </div>
        ))}
      </div>
      <div className="hud" style={{ margin: '40px 0 12px' }}>Photography direction</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {[
          { g: 'rocket' as GenId, t: 'Launch nights', d: 'Real launch photography: towers under floodlight, long exposures, exhaust lit from below. Graded cold, then grain-dithered into the violet field.' },
          { g: 'satellite' as GenId, t: 'Hardware, close', d: 'Macro shots of real machines: boards, cable looms, heat sinks, rack rails. Cold light, shallow focus, no people, no glowing brains.' },
          { g: 'swarm' as GenId, t: 'Earth from orbit', d: 'Night-side Earth and orbital imagery (NASA photography is public domain). City lights as a fleet; always duotoned violet-on-ink.' },
        ].map((p, i) => (
          <div key={p.t}>
            <div className="plate" style={{ height: 200 }}><span className="hud" style={{ position: 'absolute', top: 12, left: 14, zIndex: 2 }}>Ref {i + 1}</span><Plate gen={p.g} seed={500 + i} accent={accent} animate={false} /></div>
            <div style={{ padding: 18 }}>
              <div className="mono" style={{ color: 'var(--paper)', fontSize: 15 }}>{p.t}</div>
              <p style={{ fontSize: 13, color: 'var(--dim)', lineHeight: 1.6, margin: '8px 0 0' }}>{p.d}</p>
            </div>
          </div>
        ))}
      </div>
    </Sect>
  );
}

const POSTERS = [
  { gen: 'satellite' as GenId, seed: 78, head: 'Isolation,\nby design.', read: '1.0 m', sub: 'One compute unit per agent.' },
  { gen: 'rocket' as GenId, seed: 4, head: 'Zero to running.', read: '400 ms', sub: 'Every sandbox, every time.' },
  { gen: 'swarm' as GenId, seed: 9, head: 'One agent.\nOne box.', read: '10⁴', sub: 'Fleets that never touch.' },
];

function Posters({ accent }: { accent: string }) {
  return (
    <Sect id="applications" n="07" title="Posters" kicker="Mission series · A2 / A3">
      <Lead title="Mission posters." soft="For the office wall, launch events and the ambient display." />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 24 }}>
        {POSTERS.map((p, i) => (
          <div key={p.head} style={{ aspectRatio: '1 / 1.414', position: 'relative', border: '1px solid var(--hair)', overflow: 'hidden' }}>
            <div className="plate" style={{ position: 'absolute', inset: 0 }}><Plate gen={p.gen} seed={p.seed} accent={accent} /></div>
            <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(11,11,13,0) 45%, rgba(11,11,13,.92) 78%)' }} />
            <div style={{ position: 'absolute', top: '5%', left: '7%', right: '7%', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', color: 'var(--paper)' }}>
              <Wordmark size={9} />
              <span className="hud" style={{ textAlign: 'right', fontSize: 8 }}>Scale<br /><span className="doto" style={{ fontSize: 14, color: 'var(--paper)' }}>{GENERATORS[p.gen].scale}</span></span>
            </div>
            <div style={{ position: 'absolute', left: '7%', right: '7%', bottom: '6%' }}>
              <div className="doto" style={{ fontSize: 'clamp(26px, 3vw, 40px)', color: accent, lineHeight: 1 }}>{p.read}</div>
              <div className="h-mono" style={{ fontSize: 'clamp(22px, 2.5vw, 32px)', marginTop: 12, whiteSpace: 'pre-line' }}>{p.head}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 12 }}>{p.sub}</div>
              <div className="hud" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, marginTop: 16, paddingTop: 8, borderTop: '1px solid var(--hair-2)' }}>
                <span>platinum.dev</span><span>0{i + 1} / 03</span>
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
        <div className="plate" style={{ minHeight: 340 }}><Plate gen="rocket" seed={21} accent={accent} /></div>
        <div style={{ padding: 32, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 340 }}>
          <div style={{ color: 'var(--paper)' }}><Wordmark size={16} suffix="supply" /></div>
          <div>
            <p className="lede" style={{ marginBottom: 20 }}>Garments, patches and stickers from the sandbox program: the compute unit, the launch, the scale journey, the fleet.</p>
            <span className="cta-quiet">Enter Supply <span aria-hidden>→</span></span>
          </div>
        </div>
      </a>
    </Sect>
  );
}

const VOICE = [
  ['Measured, not hyped.', 'Boots in 400 ms.', 'Blazing-fast, next-gen sandboxes.'],
  ['Name the mechanism.', 'Each sandbox is a microVM with its own kernel.', 'Enterprise-grade security.'],
  ['Short declaratives.', 'Stop it. Resume it. Fork it.', 'Seamlessly manage the lifecycle of your environments.'],
  ['Calm under load.', 'Snapshot saved. Fork it any time.', 'Woohoo! 🎉 Your snapshot is ready!'],
];

function Voice() {
  return (
    <Sect id="voice" n="09" title="Voice" kicker="How Platinum talks">
      <Lead title="Speak like mission control." soft="Numbers first. Calm, exact, brief." />
      <div className="cells" style={{ gridTemplateColumns: '1fr' }}>
        <div className="bb-voice" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', padding: '10px 20px' }}>
          <span className="hud" style={{ color: 'var(--mute)' }}>Rule</span><span className="hud" style={{ color: 'var(--mute)' }}>Write</span><span className="hud" style={{ color: 'var(--mute)' }}>Not</span>
        </div>
        {VOICE.map(([r, y, n]) => (
          <div key={r} className="bb-voice" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', padding: '18px 20px', gap: 16, fontSize: 14 }}>
            <span className="mono" style={{ color: 'var(--paper)' }}>{r}</span>
            <span style={{ color: 'var(--fg)' }}>{y}</span>
            <span style={{ color: 'var(--mute)', textDecoration: 'line-through' }}>{n}</span>
          </div>
        ))}
      </div>
      <style>{`@media (max-width: 720px){ .bb .bb-voice{grid-template-columns:1fr!important; gap:4px!important} }`}</style>
    </Sect>
  );
}

const B = '/brand/v2';
const DOWNLOADS = [
  { name: 'Wordmark, black', bg: '#f4f4f7', src: `${B}/platinum-wordmark-black.svg`, files: ['platinum-wordmark-black.svg', 'platinum-wordmark-black-2400.png'] },
  { name: 'Wordmark, white', bg: '#0b0b0d', src: `${B}/platinum-wordmark-white.svg`, files: ['platinum-wordmark-white.svg', 'platinum-wordmark-white-2400.png'] },
  { name: 'Mark, black', bg: '#f4f4f7', src: `${B}/platinum-mark-black.svg`, files: ['platinum-mark-black.svg', 'platinum-mark-black-1024.png'] },
  { name: 'Mark, white', bg: '#0b0b0d', src: `${B}/platinum-mark-white.svg`, files: ['platinum-mark-white.svg', 'platinum-mark-white-1024.png'] },
  { name: 'App icon, dark', bg: '#f4f4f7', src: `${B}/platinum-app-icon-dark.svg`, files: ['platinum-app-icon-dark.svg', 'platinum-app-icon-dark-1024.png'] },
  { name: 'App icon, light', bg: '#0b0b0d', src: `${B}/platinum-app-icon-light.svg`, files: ['platinum-app-icon-light.svg', 'platinum-app-icon-light-1024.png'] },
];

function Downloads() {
  return (
    <Sect id="downloads" n="10" title="Downloads" kicker="SVG + PNG">
      <Lead title="Use the files." soft="Never retype the wordmark.">
        Every file comes from the same geometry the components draw. Clear space is one mark-width on every side.
        Never rotate, outline, shadow, gradient or round the mark.
      </Lead>
      <a href={`${B}/platinum-brand-v2.zip`} download className="btn btn-solid" style={{ marginBottom: 20 }}>Download all (.zip) <span className="chev">↓</span></a>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {DOWNLOADS.map((d) => (
          <figure key={d.name} style={{ margin: 0 }}>
            <div style={{ height: 180, display: 'grid', placeItems: 'center', background: d.bg, padding: 28 }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={d.src} alt={d.name} style={d.name.startsWith('Wordmark') ? { width: '82%', maxWidth: 340 } : { width: 72, height: 72 }} />
            </div>
            <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '10px 14px', borderTop: '1px solid var(--hair)' }}>
              <span className="mono" style={{ fontSize: 13 }}>{d.name}</span>
              <span style={{ display: 'flex', gap: 6 }}>
                {d.files.map((f) => <a key={f} href={`${B}/${f}`} download className="tag">{f.endsWith('.svg') ? 'SVG' : 'PNG'}</a>)}
              </span>
            </figcaption>
          </figure>
        ))}
      </div>
    </Sect>
  );
}

function Footer({ accent }: { accent: string }) {
  return (
    <footer style={{ marginTop: 120, borderTop: '1px solid var(--hair)', position: 'relative', overflow: 'hidden' }}>
      <div className="plate" style={{ position: 'absolute', inset: 0 }}><Plate gen="grain" seed={21} accent={accent} animate={false} /></div>
      <div className="wrap" style={{ position: 'relative', padding: '96px 16px 40px', display: 'grid', gap: 56, color: 'var(--paper)' }}>
        <div style={{ width: '100%', maxWidth: 1100 }}>
          <Letters size={Math.round(Math.min(120, 1100 / 7.5))} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 16 }}>
          <span className="mono" style={{ fontSize: 14 }}>Isolation, by design.</span>
          <span className="hud">© 2026 Kortix · Platinum brand v2</span>
        </div>
      </div>
      <style>{`.bb footer svg[role=img]{max-width:100%;height:auto!important;width:100%!important}`}</style>
    </footer>
  );
}

/** A small fixed control so the whole book can be read in any pairing. */
function TypeDock({ type, setType }: { type: string; setType: (t: string) => void }) {
  return (
    <div className="bb-dock" style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 30, display: 'flex', alignItems: 'center', gap: 2, padding: 4, background: 'rgba(17,17,20,.92)', border: '1px solid var(--hair-2)', backdropFilter: 'blur(6px)' }}>
      <span className="hud" style={{ padding: '0 8px', color: 'var(--mute)' }}>Type</span>
      {PAIRINGS.map((p) => (
        <button key={p.id} onClick={() => setType(p.id)} className="mono" style={{ cursor: 'pointer', border: 0, fontSize: 11, padding: '6px 9px', background: type === p.id ? 'var(--paper)' : 'transparent', color: type === p.id ? 'var(--ink)' : 'var(--dim)' }}>{p.name}</button>
      ))}
      <style>{`@media (max-width: 620px){ .bb .bb-dock{left:16px; right:16px; overflow-x:auto} }`}</style>
    </div>
  );
}

export default function BrandBook() {
  const [accent, setAccent] = useState<string>(VIOLET);
  const [type, setType] = useState<string>('geist');
  return (
    <div className="bb book" data-type={type} style={{ ['--accent' as string]: accent }}>
      <Header />
      <Hero accent={accent} />
      <Products />
      <Idea accent={accent} />
      <Mark accent={accent} />
      <Wordmarks accent={accent} />
      <Color accent={accent} setAccent={setAccent} />
      <Type type={type} setType={setType} />
      <Interface accent={accent} />
      <Imagery accent={accent} />
      <Sect id="covers" n="06.1" title="Cover studio" kicker="Blog, launch and social images">
        <Lead title="A viewfinder over a plate." soft="That is the whole cover system.">
          Corner brackets, the wordmark, the plate&apos;s SCALE readout, a short title on the baseline. Export at 1600 × 900 for the
          blog or 2400 × 1350 for launches.
        </Lead>
        <CoverStudio accent={accent} />
      </Sect>
      <Posters accent={accent} />
      <SupplyTeaser accent={accent} />
      <Voice />
      <Downloads />
      <Footer accent={accent} />
      <TypeDock type={type} setType={setType} />
    </div>
  );
}
