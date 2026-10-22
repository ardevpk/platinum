// Four hero options for the full-page homepage, chosen with ?hero=a|b|c|d so
// they can be compared on the real page. All four carry the same words; each
// has its own background.
//   A  text left over the violet grain, a field of face-centred marks (the
//      fleet as identical cells), a few lit
//   B  a tight centred stack over the live compute unit, stretched edge to
//      edge (the only option that uses the 3D unit)
//   C  image-first: the launch tower full-bleed, cropped off the right edge,
//      words bottom-left, the three products as chips along the bottom
//   D  type-first on a hairline grid: a full-width headline, the three
//      products as readouts, the swarm in a framed viewfinder

import InstallCode from '../../../_landing/install-code';
import type { Tab } from '../../../_landing/snippets';
import HeroJourney from './hero-journey';
import MarkField from './mark-field';
import Plate from '../../_kit/plate';
import { ContactButton } from './contact';
import { PRODUCTS } from './products';

export type HeroId = 'a' | 'b' | 'c' | 'd';
export const HERO_IDS: HeroId[] = ['a', 'b', 'c', 'd'];

const H1 = 'The cloud purpose-built for AI.';
const LEDE = 'Sandboxes, volumes and inference for hundreds of thousands of agents: every agent gets its own computer, running in 400 ms, all sharing one filesystem, thinking with models that keep nothing.';

function Actions({ center }: { center?: boolean }) {
  return (
    <div className="fl-actions" style={center ? { justifyContent: 'center' } : undefined}>
      <a href="/dashboard#signup" className="ps-btn">Start building <span aria-hidden>›</span></a>
      <ContactButton className="ps-btn ps-btn-q">Talk to us</ContactButton>
    </div>
  );
}

const READ: Record<string, [string, string]> = {
  sandboxes: ['400 ms', 'from nothing to a running computer'],
  volumes: ['1 volume', 'shared by every agent, in one state'],
  inference: ['zero', 'prompts and outputs retained'],
};

export default function Hero({ v, codeHtml }: { v: HeroId; codeHtml: Record<Tab, string> }) {
  if (v === 'b') {
    return (
      <section id="readme" className="fl-hero hb">
        <HeroJourney />
        <div className="hb-shade" aria-hidden />
        <div className="fl-wrap hb-in">
          <h1 className="ps-h1 fl-h1 hb-h1">{H1}</h1>
          <p className="pt-lede fl-hero-lede hb-lede">{LEDE}</p>
          <Actions center />
          <div className="hb-cmd"><b>$</b> npm install -g @platinum-dev/cli</div>
        </div>
      </section>
    );
  }
  if (v === 'c') {
    return (
      <section id="readme" className="fl-hero hc">
        <div className="hc-art" aria-hidden><Plate gen="rocket" seed={4} accent="#8b7bff" /></div>
        <div className="hc-shade" aria-hidden />
        <div className="fl-wrap hc-in">
          <h1 className="ps-h1 fl-h1">{H1}</h1>
          <p className="pt-lede fl-hero-lede">{LEDE}</p>
          <Actions />
        </div>
        <div className="hc-chips">
          <div className="fl-wrap hc-chips-in">
            {PRODUCTS.map((p) => (
              <a key={p.id} href={`#${p.id}`} className="hc-chip" style={{ ['--light' as string]: p.light }}>
                <span className="sq" aria-hidden /><span className="nm">{p.name}</span><span className="ln">{p.line}</span><span className="ix">{p.ix}</span>
              </a>
            ))}
          </div>
        </div>
      </section>
    );
  }
  if (v === 'd') {
    return (
      <section id="readme" className="hd">
        <div className="fl-wrap">
          <div className="hd-top">
            <h1 className="ps-h1 hd-h1">{H1}</h1>
            <div className="hd-vf">
              <Plate gen="swarm" seed={9} accent="#8b7bff" />
              <span className="hd-vf-k">Fleet · 10⁴ boxes</span>
              <span className="hd-tick tl" /><span className="hd-tick tr" /><span className="hd-tick bl" /><span className="hd-tick br" />
            </div>
          </div>
          <div className="hd-mid">
            <p className="pt-lede fl-hero-lede">{LEDE}</p>
            <Actions />
          </div>
          <div className="hd-row">
            {PRODUCTS.map((p) => (
              <a key={p.id} href={`#${p.id}`} className="hd-cell" style={{ ['--light' as string]: p.light }}>
                <span className="hd-name"><span className="sq" aria-hidden />{p.name}<span className="ix">{p.ix}</span></span>
                <span className="doto hd-v">{READ[p.id][0]}</span>
                <span className="hd-s">{READ[p.id][1]}</span>
                <span className="hd-ln">{p.line}</span>
              </a>
            ))}
          </div>
        </div>
      </section>
    );
  }
  return (
    <section id="readme" className="fl-hero ha">
      <MarkField />
      <div className="fl-hero-shade" aria-hidden />
      <div className="fl-wrap fl-hero-in">
        <h1 className="ps-h1 fl-h1">{H1}</h1>
        <p className="pt-lede fl-hero-lede">{LEDE}</p>
        <Actions />
        <div className="fl-install pt-frame"><InstallCode html={codeHtml} /></div>
      </div>
    </section>
  );
}

/** A small fixed switch so the four options can be flipped live on the concept page. */
export function HeroChooser({ v }: { v: HeroId }) {
  return (
    <nav className="hx" aria-label="Hero option">
      <span className="hx-k">Hero</span>
      {HERO_IDS.map((id) => (
        <a key={id} href={`?hero=${id}`} data-on={id === v ? '1' : '0'} aria-current={id === v ? 'true' : undefined}>{id.toUpperCase()}</a>
      ))}
    </nav>
  );
}
