// /brand/site — the homepage concept, v3. The live landing's own skeleton
// (split pane, the scale journey on the left, a README-style document on the
// right with its underline tabs) carrying the v2 brand: the drawn wordmark,
// Doto readouts, viewfinder plates, and copy about only what we sell —
// sandboxes, agent swarms on them, volumes and inference.

import type { Metadata } from 'next';
import '../../_landing/landing.css';
import InstallCode from '../../_landing/install-code';
import Economics from '../../_landing/economics';
import { highlight } from '../../_landing/highlight';
import { SNIPPETS, type Tab } from '../../_landing/snippets';
import LeftPane from './_parts/left-pane';
import SitePane from './_parts/site-pane';
import Viewfinder from './_parts/viewfinder';
import { ForkFig, EgressFig, VolumeFig } from './_parts/diagrams';
import { POSTS } from './_parts/posts';
import './site.css';

export const metadata: Metadata = {
  title: 'Homepage concept',
  description: 'The Platinum homepage in the v2 brand system. A concept, not live.',
  robots: { index: false },
};

const PAD = 'px-6 sm:px-10 lg:px-14';

const SANDBOX = [
  { k: 'Boot', v: 'A fresh microVM from any template, running in 400 ms.', c: 'pt sandbox create -t pt-base' },
  { k: 'Stop & resume', v: 'Stop it at any time and resume it exactly where it was. Compute billing stops with it.', c: 'pt sandbox stop <id>' },
  { k: 'Snapshot & fork', v: 'Point-in-time snapshots. Fork a running sandbox into a new one.', c: 'pt sandbox fork <id>' },
  { k: 'Egress', v: 'Allow or deny outbound traffic by host or CIDR, per sandbox.', c: 'pt sandbox egress <id> --mode allow' },
  { k: 'Secrets', v: 'A credential the sandbox can spend but never holds. The value is written at the boundary.', c: 'pt sandbox create --secret <name>' },
  { k: 'Preview URLs', v: 'Expose a port and share it. Signed unless you make it public.', c: 'pt sandbox expose <id> 8080' },
];

const DAY = [
  { t: '0 ms', s: 'create' },
  { t: '400 ms', s: 'running', on: true },
  { t: 'stop', s: 'disk only' },
  { t: 'resume', s: 'where it was', on: true },
  { t: '× 100', s: 'forked' },
];

const HARNESSES = ['Codex', 'Claude Code', 'OpenCode', 'Pi', 'your own'];

export default async function HomeConcept() {
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pt-site" style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
      <LeftPane />
      <SitePane>
        {/* ── README ─────────────────────────────────────────────────── */}
        <section id="readme" className={`${PAD} py-16`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">README</span><span className="pt-concept">Concept · not live</span></div>
          <h1 className="pt-hero-h1" style={{ color: 'var(--pt-100)', marginBottom: 20 }}>The sandbox cloud for AI agents.</h1>
          <p className="pt-lede">
            Small, powerful computers for AI agents. Each one is its own microVM with its own kernel. They <strong>boot in 400 ms</strong>,
            stop and resume <strong>at any time</strong>, and bill by the second.
          </p>
          <div className="pt-readouts">
            <div><div className="doto">400 ms</div><div className="k">Cold start</div></div>
            <div><div className="doto">1 s</div><div className="k">Billing granularity</div></div>
            <div><div className="doto">$10</div><div className="k">Free credit</div></div>
          </div>
          <div className="pt-frame" style={{ maxWidth: 760 }}><InstallCode html={codeHtml} /></div>
        </section>

        {/* ── SANDBOXES ──────────────────────────────────────────────── */}
        <section id="sandboxes" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Sandboxes</span><span className="pt-band-meta">Cloud Hypervisor microVMs</span></div>
          <h2 className="pt-h2">Small computers, <span className="dim">sealed at the boundary.</span></h2>
          <p className="pt-lede">Give every agent its own machine. Nothing it runs can reach the host or the next sandbox, and its network reaches only what you allow.</p>
          <Viewfinder g="rocket" seed={78} tag={<>Launch · <b>400 ms to running</b></>} label="template · pt-base" style={{ aspectRatio: '16 / 8', marginBottom: 28 }} />
          <div className="pt-rail" aria-label="A sandbox's day">
            {DAY.map((d) => (
              <div key={d.s} className={d.on ? 'on' : ''}><div className="doto">{d.t}</div><div className="st">{d.on ? <b>{d.s}</b> : d.s}</div></div>
            ))}
          </div>
          <div className="pt-specs">
            {SANDBOX.map((s) => (
              <div key={s.k} className="pt-spec">
                <div className="pt-spec-k">{s.k}</div>
                <div className="pt-spec-v">{s.v}</div>
                <div className="pt-spec-c">$ {s.c}</div>
              </div>
            ))}
          </div>

          {/* agent swarms live on sandboxes, so they sit in this section */}
          <div className="pt-sub"><span className="pt-label">Agent swarms</span></div>
          <h3 className="pt-h2" style={{ fontSize: 'clamp(22px, 2.1vw, 28px)' }}>One snapshot. <span className="dim">A hundred agents.</span></h3>
          <p className="pt-lede">
            Get one sandbox exactly right, then fork it. Every copy starts from the same disk, so a swarm of agents runs in
            parallel from identical state, and a failed run is just one box you throw away.
          </p>
          <div className="pt-two" style={{ marginBottom: 20 }}>
            <Viewfinder g="swarm" seed={100} tag={<>Fleet · <b>100 forks</b></>} label="one sandbox per agent" style={{ minHeight: 300 }} />
            <div style={{ padding: '22px 22px 18px', display: 'flex', flexDirection: 'column', gap: 18 }}>
              <div style={{ height: 190, ['--pt-violet' as string]: '#8b7bff' }}><ForkFig /></div>
              <div className="pt-label">Any harness</div>
              <div className="pt-chips">{HARNESSES.map((h) => <span key={h} className="pt-chip">{h}</span>)}</div>
            </div>
          </div>
          <div className="pt-term">
            <div className="pt-term-h"><span>fork.sh</span><span>bash</span></div>
            <pre>
              <span className="p">$</span> BASE=$(pt sandbox create -t pt-base -q){'\n'}
              <span className="p">$</span> pt sandbox exec $BASE <span className="s">&apos;git clone … &amp;&amp; npm ci&apos;</span>{'\n'}
              <span className="p">$</span> <span className="m">for</span> i <span className="m">in</span> $(seq 100); <span className="m">do</span> pt sandbox fork $BASE -q &amp; <span className="m">done</span>
            </pre>
          </div>

          <div className="pt-sub"><span className="pt-label">Egress</span></div>
          <div className="pt-two">
            <div style={{ padding: 22, height: 260 }}><EgressFig /></div>
            <div style={{ padding: '24px 24px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 12 }}>
              <div className="pt-spec-k">Open only what you name.</div>
              <p className="pt-spec-v" style={{ margin: 0 }}>
                Set an allowlist and an agent reaches those hosts and nothing else. Bind a secret and only its exact HTTPS host ever sees
                it, written into the request at the boundary, never into the sandbox.
              </p>
            </div>
          </div>
        </section>

        {/* ── VOLUMES ────────────────────────────────────────────────── */}
        <section id="volumes" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Volumes</span><span className="pt-band-meta">Versioned disks</span></div>
          <h2 className="pt-h2">A filesystem <span className="dim">that outlives the sandbox.</span></h2>
          <p className="pt-lede">Mount the same volume into any sandbox. Commit what it changed, pull what everyone else did. Read and write it with no sandbox running at all.</p>
          <div className="pt-two" style={{ marginBottom: 20 }}>
            <div style={{ padding: 22, height: 250 }}><VolumeFig /></div>
            <Viewfinder g="contour" seed={1268} tag={<>Volume · <b>data</b></>} label="commit · pull · per file" style={{ minHeight: 250 }} animate={false} />
          </div>
          <div className="pt-cells">
            <div><h4>Mount anywhere</h4><p>Attach at create. Every sandbox that mounts it sees the same files.</p><code><b>$</b> pt sandbox create -v data:/data</code></div>
            <div><h4>Commit and pull</h4><p>Last writer wins, per file. History you can tag, fork and restore.</p><code><b>$</b> pt vol log data</code></div>
            <div><h4>No sandbox required</h4><p>Copy files in and out straight from the API, with nothing running.</p><code><b>$</b> pt vol cp -r ./ds data:/</code></div>
          </div>
        </section>

        {/* ── INFERENCE ──────────────────────────────────────────────── */}
        <section id="inference" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Inference</span><span className="pt-concept">Early access</span></div>
          <h2 className="pt-h2">Open models, <span className="dim">next to your sandboxes.</span></h2>
          <p className="pt-lede">One OpenAI-compatible API on the same key and the same bill. <strong>Zero retention</strong>, and the model maker&apos;s standard price at every hour of the day.</p>
          <div className="pt-two pt-two-wide" style={{ marginBottom: 20 }}>
            <div className="pt-term" style={{ border: 0 }}>
              <div className="pt-term-h"><span>agent.ts</span><span>openai sdk</span></div>
              <pre>
                <span className="m">import</span> OpenAI <span className="m">from</span> <span className="s">&apos;openai&apos;</span>;{'\n\n'}
                <span className="m">const</span> ai = <span className="m">new</span> OpenAI({'{'}{'\n'}
                {'  '}baseURL: <span className="s">&apos;https://api.platinum.dev/v1/inference&apos;</span>,{'\n'}
                {'  '}apiKey: process.env.PLATINUM_API_KEY,{'\n'}
                {'}'});{'\n\n'}
                <span className="m">await</span> ai.chat.completions.create({'{'}{'\n'}
                {'  '}model: <span className="s">&apos;glm-5.3-flash&apos;</span>,{'\n'}
                {'  '}messages,{'\n'}
                {'}'});
              </pre>
            </div>
            <Viewfinder g="streaks" seed={1839} tag={<>Inference · <b>streaming</b></>} label="one column per request" style={{ minHeight: 280 }} />
          </div>
          <div className="pt-models">
            {[['deepseek-v4.1-flash', '0.30', '1.20'], ['glm-5.3-flash', '0.15', '0.50']].map(([id, i, o]) => (
              <div key={id} className="pt-model">
                <span className="id">{id}</span>
                <span className="doto">${i}<small>in / 1M</small></span>
                <span className="doto">${o}<small>out / 1M</small></span>
              </div>
            ))}
          </div>
        </section>

        {/* ── PRICING (the live calculator) ─────────────────────────── */}
        <section id="pricing" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Pricing</span></div>
          <h2 className="pt-h2" style={{ marginBottom: 40 }}>Same sandboxes. <span className="pt-metal">Lower bill.</span></h2>
          <Economics />
        </section>

        {/* ── LOG ────────────────────────────────────────────────────── */}
        <section id="log" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Log</span><a href="/brand/site/blog" className="pt-band-meta" style={{ color: 'var(--pt-400)' }}>All entries →</a></div>
          <h2 className="pt-h2" style={{ marginBottom: 28 }}>Notes from running it. <span className="dim">Every one a real change.</span></h2>
          <div className="pt-log">
            {POSTS.slice(0, 4).map((p) => (
              <a key={p.slug} href={`/brand/site/blog#${p.slug}`} className="pt-entry">
                <div className="date"><span className="doto">{p.day}</span><span>{p.month} 2026</span></div>
                <div style={{ minWidth: 0 }}><div className="tag">{p.tag}</div><div className="title">{p.title}</div></div>
                <Viewfinder g={p.g} seed={p.seed} accent={p.accent} animate={false} label={p.from} />
              </a>
            ))}
          </div>
        </section>

        {/* ── GET STARTED ───────────────────────────────────────────── */}
        <section id="start" className={`${PAD} py-20 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Get started</span></div>
          <h2 className="pt-h2" style={{ marginBottom: 40 }}>Start building.</h2>
          <div className="grid sm:grid-cols-3" style={{ maxWidth: 940, borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {[
              { k: 'Cloud', t: 'Open the dashboard', href: '/dashboard#login', cta: 'Dashboard' },
              { k: 'Migrate', t: 'Switch in an afternoon', href: '/docs', cta: 'Read the docs' },
              { k: 'Enterprise', t: 'Talk to us', href: '/contact', cta: 'Get in touch' },
            ].map((c) => (
              <a key={c.k} href={c.href} className="group block p-6 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
                <div className="pt-label mb-4" style={{ fontSize: 9.5 }}>{c.k}</div>
                <div className="text-[15px] mb-6" style={{ color: 'var(--pt-100)' }}>{c.t}</div>
                <div className="text-[12px] flex items-center gap-1.5" style={{ color: 'var(--pt-300)' }}>{c.cta}<span className="transition-transform group-hover:translate-x-1">→</span></div>
              </a>
            ))}
          </div>
          <div className="pt-foot">
            <span>© 2026 Kortix · Platinum</span>
            <span style={{ display: 'flex', gap: 18 }}><a href="/docs">Docs</a><a href="/brand">Brand</a><a href="/brand/supply">Supply</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></span>
          </div>
        </section>
      </SitePane>
    </div>
  );
}
