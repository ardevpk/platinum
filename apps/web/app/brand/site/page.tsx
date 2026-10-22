// /brand/site — the homepage concept, v5: a regular full-page website, top
// to bottom, in the /brand system (Geist headlines and body, IBM Plex Mono
// labels and code, Doto readouts, the drawn wordmark, one light per product).
// The AI agent cloud, told as three products: Sandboxes, Volumes,
// Inference. One visual per section. The split-pane variant with the scale
// journey lives at /brand/site/split. ?hero=a|b|c|d picks one of four hero
// compositions (see _parts/heroes.tsx) for comparison.

import type { Metadata } from 'next';
import '../../_landing/landing.css';
import { highlight } from '../../_landing/highlight';
import { SNIPPETS, type Tab } from '../../_landing/snippets';
import FullHeader from './_parts/full-header';
import ProductCards from './_parts/product-cards';
import FleetPricing from './_parts/fleet-pricing';
import ProductVisual from './_parts/product-visual';
import RevealFooter from '../_kit/reveal-footer';
import Hero, { HERO_IDS, HeroChooser, type HeroId } from './_parts/heroes';
import { ContactButton, ContactDialog } from './_parts/contact';
import { MODELS, product } from './_parts/products';
import './site.css';
import './full.css';

export const metadata: Metadata = {
  title: 'Homepage concept',
  description: 'The Platinum homepage in the brand system: the AI agent cloud. A concept, not live.',
  robots: { index: false },
};

const SBX = product('sandboxes'), VOL = product('volumes'), INF = product('inference');

const SANDBOX = [
  { k: 'A computer per agent', v: 'Every sandbox is a full Linux computer with its own kernel, disk and network: isolated like a virtual machine, fast like a container. Running in 400 ms.', c: 'pt sandbox create -t pt-base' },
  { k: 'Stop, resume, fork', v: 'Stop it at any time and resume it where it was. Snapshot one state and fork it into billions of agents.', c: 'pt sandbox fork <id>' },
  { k: 'Egress and secrets', v: 'Set an allowlist per sandbox. Bind a secret and only its exact HTTPS host ever sees it.', c: 'pt sandbox egress <id> --mode allow' },
  { k: 'Preview URLs', v: 'Expose a port and share the link, signed unless you make it public. Billed by the second.', c: 'pt sandbox expose <id> 8080' },
];

const VOLUME = [
  { k: 'Always in sync', v: 'Every agent, one shared state. A write on any mount reaches all the others on its own within seconds; simultaneous writes keep the newer file and save the older as a conflict copy.', c: 'pt sandbox create -v data:/data' },
  { k: 'Or commit and pull', v: 'Give each mount a private working copy instead: commit what one changed, pull what the others did, merged per file; the last writer wins.', c: 'pt vol log data' },
  { k: 'Branch any version', v: 'Fork a new volume from any commit or tag, instantly, whatever its size.', c: 'pt vol fork data exp --at v1' },
  { k: 'No sandbox needed', v: 'Copy files in and out straight from the CLI or the API, with nothing running.', c: 'pt vol cp -r ./ds data:/' },
];

const INFERENCE = [
  { k: 'Any OpenAI client', v: 'Set the base URL and a Platinum key, then call chat completions. Tools on every model; images and reasoning effort where the model lists them.' },
  { k: 'Zero data retention', v: 'Prompts and outputs are never stored or used for training.' },
  { k: 'One price per model', v: 'The model maker’s standard list price, at every hour of the day. Billed per token.' },
];

// one theme: how fast a sandbox moves through its life (docs/LIMITATIONS.md,
// measured on our hosts; 400 ms is the published end-to-end figure)
const READOUTS = [
  { v: '400 ms', k: 'Create', s: 'From nothing to a running computer' },
  { v: '104 ms', k: 'Resume', s: 'A paused sandbox, back where it stopped' },
  { v: '4 ms', k: 'Run a command', s: 'Round trip into the sandbox' },
  { v: '1 call', k: 'Fork', s: 'Snapshot one state, start many from it' },
]

const LOG = [
  { slug: 'volumes', tag: 'Volumes', title: 'How volumes work: one filesystem for billions of agents' },
  { slug: 'pricing', tag: 'Pricing', title: 'How we price a sandbox, to the second' },
  { slug: 'cold-start', tag: 'Sandboxes', title: 'Inside a 400 ms cold start' },
];

const HARNESSES = ['Codex', 'Claude Code', 'OpenCode', 'Pi', 'your own'];

function Band({ name, ix, light, meta }: { name: string; ix?: string; light?: string; meta?: React.ReactNode }) {
  return (
    <div className="pt-band ps-band" style={light ? { ['--light' as string]: light } : undefined}>
      <span className="pt-label">{light && <span className="ps-sq" aria-hidden />}{name}{ix && <span className="ps-ix">{ix}</span>}</span>
      {meta && <span className="pt-band-meta">{meta}</span>}
    </div>
  );
}

function Rows({ rows, ix, light }: { rows: { k: string; v: string; c?: string }[]; ix: string; light: string }) {
  return (
    <div className="ps-rows" style={{ ['--light' as string]: light }}>
      {rows.map((r, i) => (
        <div key={r.k} className="ps-row" data-code={r.c ? '1' : '0'}>
          <span className="n">{ix}.{i + 1}</span>
          <div style={{ minWidth: 0 }}><div className="k">{r.k}</div><div className="v">{r.v}</div></div>
          {r.c && <code className="c"><b>$</b> {r.c}</code>}
        </div>
      ))}
    </div>
  );
}

/** A product banner: name and one line over the product's single plate. */
function Banner({ id, title, dim, lede, art, light, children }: {
  id: string; title: string; dim: string; lede: string; art: 'sandboxes' | 'volumes' | 'inference'; light: string; children?: React.ReactNode;
}) {
  return (
    <div className="fl-banner" style={{ ['--light' as string]: light }}>
      <div className="fl-banner-art"><ProductVisual kind={art} light={light} /></div>
      <div className="fl-banner-txt">
        <h2 className="ps-h2">{title} <span className="dim">{dim}</span></h2>
        <p className="pt-lede">{lede}</p>
        <div className="fl-actions">
          <a href="/docs" className="ps-btn ps-btn-q">Read the docs <span aria-hidden>→</span></a>
          {children}
        </div>
      </div>
      <span className="fl-banner-ix" aria-hidden>{id}</span>
    </div>
  );
}

export default async function HomeConcept({ searchParams }: { searchParams: Promise<{ hero?: string }> }) {
  const q = (await searchParams).hero;
  const hero: HeroId = HERO_IDS.includes(q as HeroId) ? (q as HeroId) : 'a';
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pt-site fl">
      <div className="reveal-page">
      <FullHeader />

      {/* ── HERO ──────────────────────────────────────────────────────── */}
      <Hero v={hero} codeHtml={codeHtml} />

      {/* ── PRODUCTS ──────────────────────────────────────────────────── */}
      <section id="products" className="fl-sec">
        <div className="fl-wrap">
          <Band name="Products" />
          <h2 className="ps-h2">One cloud, <span className="dim">three products.</span></h2>
          <p className="pt-lede">Give every agent a machine, a filesystem it shares with every other agent, and models to think with. Use one, or all three on one bill.</p>
          <ProductCards />
        </div>
      </section>

      {/* ── SANDBOXES ─────────────────────────────────────────────────── */}
      <section id="sandboxes" className="fl-sec" style={{ ['--light' as string]: SBX.light }}>
        <div className="fl-wrap">
          <Band name="Sandboxes" ix={SBX.ix} light={SBX.light} />
          <Banner id={SBX.ix} title="Sandboxes." dim="A computer per agent, sealed at the boundary." art="sandboxes" light={SBX.light}
            lede="Every agent gets its own computer: its own kernel, disk and network, running in 400 ms. Nothing it runs reaches the host or the next sandbox, and its network reaches only what you allow." />
          <Rows rows={SANDBOX} ix="1" light={SBX.light} />
          <p className="fl-tech">Under the hood: each sandbox is a Cloud Hypervisor microVM.</p>
          <div id="swarms" className="fl-swarm">
            <div className="fl-swarm-t">
              <div className="pt-label" style={{ color: SBX.light }}>Agent swarms</div>
              <h3>One snapshot. Billions of agents.</h3>
              <p>Get one sandbox exactly right, snapshot it, then fork it. Every copy starts from the same disk, so the whole swarm runs from identical state, and a failed run is one box you throw away.</p>
              <div className="pt-chips">{HARNESSES.map((h) => <span key={h} className="pt-chip">{h}</span>)}</div>
            </div>
            <div className="ps-code">
              <div className="ps-code-h"><span>fork.sh</span><span>bash</span></div>
              <pre>
                <span className="p">$</span> BASE=$(pt sandbox create -t pt-base -q){'\n'}
                <span className="p">$</span> pt sandbox snapshot $BASE{'\n'}
                <span className="p">$</span> <span className="m">for</span> i <span className="m">in</span> $(seq 1000); <span className="m">do</span>{'\n'}
                {'    '}pt sandbox fork $BASE -q &amp;{'\n'}
                {'  '}<span className="m">done</span>
              </pre>
            </div>
          </div>
        </div>
      </section>

      {/* ── VOLUMES ───────────────────────────────────────────────────── */}
      <section id="volumes" className="fl-sec" style={{ ['--light' as string]: VOL.light }}>
        <div className="fl-wrap">
          <Band name="Volumes" ix={VOL.ix} light={VOL.light} />
          <Banner id={VOL.ix} title="Volumes." dim="One filesystem, shared by billions of agents." art="volumes" light={VOL.light}
            lede="Mount one volume into every sandbox and every agent works from the same files, in one shared state that stays in sync on its own. Prefer private working copies? Commit and pull instead, and branch any version. Read and write it with no sandbox running at all." />
          <Rows rows={VOLUME} ix="2" light={VOL.light} />
        </div>
      </section>

      {/* ── INFERENCE ─────────────────────────────────────────────────── */}
      <section id="inference" className="fl-sec" style={{ ['--light' as string]: INF.light }}>
        <div className="fl-wrap">
          <Band name="Inference" ix={INF.ix} light={INF.light} meta={<span className="ps-early">Early access</span>} />
          <Banner id={INF.ix} title="Inference." dim="Models from China, with zero data retention." art="inference" light={INF.light}
            lede="DeepSeek and GLM behind one OpenAI-compatible API, next to your sandboxes. Prompts and outputs are never stored or used for training, and every model has one fixed price at every hour." />
          <div className="ps-models">
            {MODELS.map((m) => (
              <article key={m.id} id={m.anchor} className="ps-model" style={{ scrollMarginTop: 120 }}>
                <header>
                  <span className="mono-sq" aria-hidden>{m.mono}</span>
                  <span style={{ minWidth: 0 }}><span className="nm">{m.name}</span><span className="mk">{m.maker} · China</span></span>
                  <span className="zdr">Zero retention</span>
                </header>
                <code className="id">{m.id}</code>
                <dl className="specs">
                  <div><dt>Context</dt><dd>{m.context}</dd></div>
                  <div><dt>Max output</dt><dd>{m.maxOut}</dd></div>
                  <div><dt>Vision</dt><dd>{m.vision ? 'Yes' : 'No'}</dd></div>
                  <div><dt>Reasoning</dt><dd>{m.efforts.join(' · ')}</dd></div>
                </dl>
                <div className="price">
                  <div><span className="doto">${m.price.input}</span><span className="u">input</span></div>
                  <div><span className="doto">${m.price.cached}</span><span className="u">cached</span></div>
                  <div><span className="doto">${m.price.output}</span><span className="u">output</span></div>
                </div>
                <div className="per">USD per 1M tokens · one price at all hours</div>
              </article>
            ))}
          </div>
          <div className="ps-split ps-split-code fl-inf-code">
            <div className="ps-code" style={{ border: 0 }}>
              <div className="ps-code-h"><span>agent.py</span><span>openai sdk</span></div>
              <pre>
                <span className="m">import</span> os{'\n'}
                <span className="m">from</span> openai <span className="m">import</span> OpenAI{'\n\n'}
                client = OpenAI({'\n'}
                {'    '}base_url=<span className="s">&quot;https://api.platinum.dev/v1/inference&quot;</span>,{'\n'}
                {'    '}api_key=os.environ[<span className="s">&quot;PLATINUM_API_KEY&quot;</span>],{'\n'}
                ){'\n\n'}
                client.chat.completions.create({'\n'}
                {'    '}model=<span className="s">&quot;deepseek-v4.1-flash&quot;</span>,{'\n'}
                {'    '}messages=[{'{'}<span className="s">&quot;role&quot;</span>: <span className="s">&quot;user&quot;</span>, <span className="s">&quot;content&quot;</span>: <span className="s">&quot;…&quot;</span>{'}'}],{'\n'}
                )
              </pre>
            </div>
            <div className="ps-split-b">
              <Rows rows={INFERENCE} ix="3" light={INF.light} />
              <div className="ps-access">
                <ContactButton className="ps-btn" topic="Inference access: ">Request access <span aria-hidden>→</span></ContactButton>
                <a href="/docs" className="ps-btn ps-btn-q">Inference docs</a>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── PERFORMANCE ───────────────────────────────────────────────── */}
      <section id="performance" className="fl-sec">
        <div className="fl-wrap">
          <Band name="Performance" meta="Measured on our hosts" />
          <h2 className="ps-h2">Fast where agents wait. <span className="dim">Every step of a sandbox&apos;s life, measured.</span></h2>
          <div className="fl-readouts">
            {READOUTS.map((r) => (
              <div key={r.k}>
                <div className="doto">{r.v}</div>
                <div className="k">{r.k}</div>
                <div className="s">{r.s}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── PRICING ───────────────────────────────────────────────────── */}
      <section id="pricing" className="fl-sec">
        <div className="fl-wrap">
          <Band name="Pricing" meta="Billed by the second" />
          <h2 className="ps-h2">Competitive pricing. <span className="dim">Cheaper than every sandbox cloud we compare.</span></h2>
          <p className="pt-lede">Pick a size and a fleet. Every provider is priced from its own published rates, on one basis.</p>
          <FleetPricing />
        </div>
      </section>

      {/* ── LOG ───────────────────────────────────────────────────────── */}
      <section id="log" className="fl-sec">
        <div className="fl-wrap">
          <div className="pt-band"><span className="pt-label">Log</span><a href="/brand/site/blog" className="pt-band-meta" style={{ color: 'var(--pt-400)' }}>All entries →</a></div>
          <h2 className="ps-h2">How it works. <span className="dim">Written by the people who built it.</span></h2>
          <div className="fl-log">
            {LOG.map((p) => (
              <a key={p.slug} href={`/brand/site/blog/${p.slug}`} className="fl-post">
                <span className="tag">{p.tag}</span>
                <span className="t">{p.title}</span>
                <span className="go">Read <span aria-hidden>→</span></span>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA + FOOTER ──────────────────────────────────────────────── */}
      <section id="start" className="fl-sec fl-cta">
        <div className="fl-wrap">
          <h2 className="ps-h2 fl-cta-h">Start building. <span className="dim">Billed by the second.</span></h2>
          <div className="fl-actions">
            <a href="/dashboard#signup" className="ps-btn">Start building <span aria-hidden>›</span></a>
            <ContactButton className="ps-btn ps-btn-q">Talk to us</ContactButton>
          </div>
        </div>
      </section>
      <footer className="fl-foot">
        <div className="fl-wrap">
        <div className="fl-foot-grid">
          <div className="fl-foot-brand"><p>The AI agent cloud.</p></div>
          {[
            { h: 'Products', l: [['Sandboxes', '#sandboxes'], ['Volumes', '#volumes'], ['Inference', '#inference'], ['Agent swarms', '#swarms'], ['Pricing', '#pricing']] },
            { h: 'Developers', l: [['Docs', '/docs'], ['CLI', '/docs'], ['API reference', '/docs'], ['Log', '/brand/site/blog']] },
            { h: 'Company', l: [['Brand', '/brand'], ['Supply', '/brand/supply'], ['Privacy', '/privacy'], ['Terms', '/terms']] },
          ].map((c) => (
            <div key={c.h} className="fl-foot-col">
              <div className="h">{c.h}</div>
              {c.l.map(([t, href]) => <a key={t} href={href}>{t}</a>)}
              {c.h === 'Company' && <ContactButton className="fl-foot-btn">Contact</ContactButton>}
            </div>
          ))}
        </div>
        <div className="fl-foot-base"><a href="/brand/site/split" className="fl-classic">Classic view <span aria-hidden>→</span></a><span className="fl-concept-s">concept · not live</span></div>
        </div>
      </footer>
      </div>
      <RevealFooter base={false} />
      <ContactDialog />
      <HeroChooser v={hero} />
    </div>
  );
}
