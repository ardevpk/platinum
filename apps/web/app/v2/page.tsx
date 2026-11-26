// /v2: the alternate homepage, for the positioning "the AI cloud you can run yourself" (README, docs/POSITIONING.md).
// It sits beside the landing at "/" while the two are compared, so it is out of the index (robots noindex) and out
// of the sitemap. A site page: the site header and footer (SiteShell), the landing's tokens and voxel art, flat
// hairline frames, no motion. Statuses follow lib/roadmap.ts; the inference copy says what ships today (routing to
// API providers) and marks the rest planned.
import '../_landing/landing.css';
import './v2.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SiteShell } from '../_site/site-chrome';
import FeatureArt, { UseCaseArt } from '../_landing/feature-art';
import InstallCode from '../_landing/install-code';
import Economics from '../_landing/economics';
import { highlight } from '../_landing/highlight';
import { SNIPPETS, type Tab } from '../_landing/snippets';
import { ROADMAP_STAGES } from '@/lib/roadmap';
import { START } from '@/lib/site-nav';

export const metadata: Metadata = {
  title: { absolute: 'Platinum: the AI cloud you can run yourself' },
  description:
    'Sandboxes, volumes, CI/CD runners, apps, workers, browsers and inference on one platform. Use it hosted, or run it on infrastructure you own.',
  robots: { index: false, follow: true },
};

const SELF_HOST = '/docs/self-hosting';

type Status = 'Available' | 'Early access' | 'Planned';
const PRODUCTS: { name: string; line: string; status: Status; href?: string; art: ReactNode }[] = [
  { name: 'Sandboxes', status: 'Available', href: '/docs/sandboxes', art: <FeatureArt kind="isolate" />,
    line: 'A micro-VM per agent with its own kernel. Running in 0.6 s; stop, resume and fork without losing its place.' },
  { name: 'Volumes', status: 'Available', href: '/docs/volumes', art: <FeatureArt kind="fork" />,
    line: 'Versioned disks that outlive every machine and roll back to any commit.' },
  { name: 'CI/CD Runners', status: 'Early access', href: '/dashboard#runners', art: <UseCaseArt kind="evals" />,
    line: 'GitHub Actions jobs, each in a fresh micro-VM. Change one runs-on: line.' },
  { name: 'Apps', status: 'Early access', art: <FeatureArt kind="migrate" />,
    line: 'Deploy from Git. Traffic moves only after the new version passes its health check.' },
  { name: 'Workers', status: 'Early access', art: <FeatureArt kind="scale" />,
    line: 'Cloudflare Workers projects, unmodified, on your own hosts.' },
  { name: 'Browsers', status: 'Early access', href: '/docs/browsers', art: <UseCaseArt kind="preview" />,
    line: 'Headless Chromium over CDP that stays signed in between runs.' },
  { name: 'Inference', status: 'Early access', href: '/docs/inference', art: <UseCaseArt kind="exec" />,
    line: 'One OpenAI-compatible endpoint that routes to API providers, with failover.' },
  { name: 'GPU compute', status: 'Planned', href: '/roadmap#planned', art: <UseCaseArt kind="data" />,
    line: 'Enroll GPU machines like any host, and serve your own models on them.' },
];

const REGIONS: { name: string; hosts: number }[] = [
  { name: 'eu-west', hosts: 3 },
  { name: 'us-east', hosts: 2 },
  { name: 'your datacenter', hosts: 2 },
];

function Band({ label }: { label: string }) {
  return <div className="pt-band"><span className="pt-label">{label}</span></div>;
}

function StatusTag({ status }: { status: Status }) {
  return <span className="pt-v2-status" data-status={status}><span aria-hidden className="pt-v2-sq" />{status}</span>;
}

/** The control plane over its regions and hosts: the orchestration claim as a drawing in hairlines. */
function Topology() {
  return (
    <figure className="pt-v2-topo" aria-label="One control plane schedules work across hosts in every region, including your own datacenter.">
      <div className="pt-v2-cp">
        <span className="pt-v2-cp-name">Control plane</span>
        <span className="pt-v2-cp-parts">API · scheduler · Postgres</span>
      </div>
      <div className="pt-v2-trunk" aria-hidden />
      <div className="pt-v2-regions">
        {REGIONS.map((r) => (
          <div key={r.name} className="pt-v2-region">
            <span className="pt-v2-region-name">{r.name}</span>
            <ul className="pt-v2-hosts">
              {Array.from({ length: r.hosts }, (_, i) => <li key={i} className="pt-v2-host">KVM host</li>)}
              {r.name === 'your datacenter' ? <li className="pt-v2-host pt-v2-host-planned">GPU host · planned</li> : null}
            </ul>
          </div>
        ))}
      </div>
    </figure>
  );
}

export default async function AlternateHome() {
  const codeHtml = Object.fromEntries(
    await Promise.all(
      (Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)]),
    ),
  ) as Record<Tab, string>;

  return (
    <SiteShell className="pt-v2">
      {/* ── HERO ─────────────────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-hero">
        <p className="pt-v2-kicker">Sandboxes · Volumes · CI/CD · Apps · Workers · Browsers · Inference</p>
        <h1 className="pt-hero-h1 pt-v2-h1">
          The AI cloud <span className="pt-metal">you can run yourself.</span>
        </h1>
        <p className="pt-v2-lead">
          Every AI workload on one platform. Use it hosted, or run it on infrastructure you own and orchestrate all of it
          from one control plane. Your agents, your code and your data stay on hardware you control.
        </p>
        <div className="pt-v2-ctas">
          <a href={START.href} className="pt-btn-primary">{START.label}</a>
          <a href={SELF_HOST} className="pt-btn-secondary">Self-host Platinum</a>
        </div>
        <div className="pt-frame pt-v2-install">
          <InstallCode html={codeHtml} />
        </div>
      </section>

      {/* ── PRODUCTS ─────────────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-sec" aria-labelledby="v2-products">
        <Band label="Platform" />
        <h2 id="v2-products" className="pt-v2-h2">Every AI workload. <span className="pt-metal">One platform.</span></h2>
        <p className="pt-v2-sub">
          Sandboxes, volumes and templates are the foundation. Everything else is built on them and inherits the same
          isolation, scheduling, storage and billing.
        </p>
        <ul className="pt-v2-grid">
          {PRODUCTS.map((p) => {
            const body = (
              <>
                <span className="pt-v2-art pt-nf-art" aria-hidden>{p.art}</span>
                <StatusTag status={p.status} />
                <span className="pt-v2-name">{p.name}</span>
                <span className="pt-v2-line">{p.line}</span>
              </>
            );
            return (
              <li key={p.name} className="pt-v2-cell" data-status={p.status}>
                {p.href ? <a href={p.href} className="pt-v2-card">{body}</a> : <div className="pt-v2-card">{body}</div>}
              </li>
            );
          })}
        </ul>
      </section>

      {/* ── ORCHESTRATION ────────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-sec" aria-labelledby="v2-infra">
        <Band label="Your infrastructure" />
        <div className="pt-v2-split">
          <div>
            <h2 id="v2-infra" className="pt-v2-h2">Your machines. <span className="pt-metal">One control plane.</span></h2>
            <ul className="pt-v2-points">
              <li><strong>Any Linux machine with KVM is capacity.</strong> Enroll it with one command and the scheduler places work on it.</li>
              <li><strong>As many regions as you run.</strong> Group hosts by location and place each workload near its users or its data.</li>
              <li><strong>Nothing extra to operate.</strong> Postgres is the queue. No message broker, no service mesh, no Kubernetes.</li>
              <li><strong>Isolated by the hypervisor.</strong> Every sandbox, runner job, app and browser gets its own micro-VM and kernel.</li>
            </ul>
            <a href={SELF_HOST} className="pt-v2-more">Read the self-hosting guide →</a>
          </div>
          <Topology />
        </div>
      </section>

      {/* ── INFERENCE ────────────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-sec" aria-labelledby="v2-inference">
        <Band label="Inference" />
        <h2 id="v2-inference" className="pt-v2-h2">Inference, <span className="pt-metal">on your terms.</span></h2>
        <p className="pt-v2-sub">
          One OpenAI-compatible endpoint. Today it routes each request to on-demand API providers. Next, you add your own
          GPUs and decide how much of each model’s traffic they serve.
        </p>
        <div className="pt-v2-inf">
          <div className="pt-v2-inf-row">
            <div className="pt-v2-inf-head"><StatusTag status="Early access" /><span>Today: routing</span></div>
            <div className="pt-v2-bar" role="img" aria-label="All traffic goes to API providers, with failover between them.">
              <span className="pt-v2-seg pt-v2-seg-api" style={{ flexBasis: '100%' }}>API providers · failover between them</span>
            </div>
          </div>
          <div className="pt-v2-inf-row">
            <div className="pt-v2-inf-head"><StatusTag status="Planned" /><span>Next: hybrid</span></div>
            <div className="pt-v2-bar" role="img" aria-label="Example split: 70 percent on your GPUs, 30 percent on API providers.">
              <span className="pt-v2-seg pt-v2-seg-own" style={{ flexBasis: '70%' }}>Your GPUs · 70%</span>
              <span className="pt-v2-seg pt-v2-seg-api" style={{ flexBasis: '30%' }}>API providers · 30%</span>
            </div>
            <p className="pt-v2-note">An example split. You will set it per model and change it at any time.</p>
          </div>
        </div>
      </section>

      {/* ── HOSTED OR YOURS ──────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-sec" aria-labelledby="v2-where">
        <Band label="Where it runs" />
        <h2 id="v2-where" className="pt-v2-h2">Hosted, or <span className="pt-metal">yours.</span></h2>
        <div className="pt-v2-two">
          <div className="pt-v2-opt">
            <h3>On platinum.dev</h3>
            <p>Sign up and create a sandbox in a minute. Billed by the second, a third under other sandbox clouds.</p>
            <a href={START.href} className="pt-btn-primary">{START.label}</a>
          </div>
          <div className="pt-v2-opt">
            <h3>On your infrastructure</h3>
            <p>Run the same platform on servers you own or rent: one control plane, as many hosts and regions as you need.</p>
            <a href={SELF_HOST} className="pt-btn-secondary">Self-host Platinum</a>
          </div>
        </div>
      </section>

      {/* ── PRICING (hosted) ─────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-sec" aria-labelledby="v2-pricing">
        <Band label="Hosted pricing" />
        <h2 id="v2-pricing" className="pt-v2-h2">Same sandboxes. <span className="pt-metal">Lower bill.</span></h2>
        <div className="pt-v2-econ"><Economics /></div>
      </section>

      {/* ── ROADMAP ──────────────────────────────────────────────────── */}
      <section className="pt-site-wrap pt-v2-sec" aria-labelledby="v2-roadmap">
        <Band label="Roadmap" />
        <h2 id="v2-roadmap" className="pt-v2-h2">Where Platinum is going.</h2>
        <div className="pt-v2-road">
          {ROADMAP_STAGES.map(({ stage, items }) => (
            <div key={stage} className="pt-v2-road-col">
              <StatusTag status={stage} />
              <ul>{items.map((i) => <li key={i.title}>{i.title}</li>)}</ul>
            </div>
          ))}
        </div>
        <a href="/roadmap" className="pt-v2-more">See the full roadmap →</a>
      </section>
    </SiteShell>
  );
}
