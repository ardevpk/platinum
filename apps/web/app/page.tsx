// Platinum landing — split-screen, sharp edges, off-white metallic primary.
// Server component; interactive bits live in /_landing/* client components.

import './_landing/landing.css';
import LandingCtaProbe from './_landing/cta-probe';
import JourneyMount from './_landing/journey-mount';
import JourneyNoiseBg from './_landing/journey-noise-bg';
import JourneyQuote from './_landing/journey-quote';
import ScaleHud from './_landing/scale-hud';
import RightPane from './_landing/right-pane';
import InstallCode from './_landing/install-code';
import Economics from './_landing/economics';
import WheelForwarder from './_landing/wheel-forwarder';

export default function Home() {
  return (
    <div
      className="landing-root"
      style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}
    >
      {/* ─────────────────────────── LEFT (fixed) ─────────────────────────── */}
      <aside
        className="pt-left pt-frame-r"
        style={{
          position: 'relative',
          width: '42%',
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          overflow: 'hidden',
        }}
      >
        {/* frosted-glass noise backdrop (ours, GrainGradient-based) */}
        <JourneyNoiseBg />
        {/* full-bleed WebGL journey — composites on top, transparent where empty */}
        <JourneyMount />
        {/* subtle depth vignette over the scene */}
        <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />

        {/* scale readout rail — the only on-canvas text */}
        <ScaleHud />

        {/* header: just the wordmark */}
        <header
          className="flex items-center px-8"
          style={{ height: 60, flexShrink: 0, position: 'relative', zIndex: 3 }}
        >
          <a href="/" className="flex items-center gap-3">
            <span className="logo-mark" style={{ width: 12, height: 12 }} />
            <span style={{ color: 'var(--pt-100)', letterSpacing: '0.22em', fontSize: 12 }}>
              PLATINUM
            </span>
          </a>
        </header>

        {/* the journey owns the whole pane */}
        <div style={{ flex: '1 1 auto', minHeight: 0 }} />

        {/* bottom bar — quiet CTA left, scene quote right (same baseline) */}
        <div
          className="px-12 pb-12 flex items-end justify-between"
          style={{ flexShrink: 0, position: 'relative', zIndex: 3, gap: '1.5rem' }}
        >
          <div>
            <a id="hero-cta-primary" href="/dashboard#login" className="pt-cta-quiet">
              Get Started <span style={{ marginLeft: 5 }}>→</span>
            </a>
            {/* probe-managed CTA swap target — kept hidden so the probe's
                classList toggle has something to grab without changing layout. */}
            <a id="hero-signup" href="/dashboard#signup" className="hidden" />
          </div>
          <JourneyQuote />
        </div>

        <LandingCtaProbe />
        <WheelForwarder />
      </aside>

      {/* ───────────────────────── RIGHT (scrollable) ─────────────────────── */}
      <RightPane>
        {/* ── README ───────────────────────────────────────────────────── */}
        <section id="readme" className="px-14 py-16" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-6">README</div>

          <p style={{
            color: 'var(--pt-200)',
            fontSize: 22,
            lineHeight: 1.45,
            letterSpacing: '-0.012em',
            maxWidth: 720,
            marginBottom: 14,
          }}>
            The sandbox cloud for AI agents. Every sandbox is a{' '}
            <strong style={{ fontWeight: 600, color: 'var(--pt-50)' }}>real VM</strong> —{' '}
            <strong style={{ fontWeight: 600, color: 'var(--pt-50)' }}>a third of the price</strong>, just as fast.
          </p>

          <p className="text-[13.5px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 660 }}>
            One KVM microVM per sandbox, billed by the second. Drop-in for the E2B and Daytona
            SDKs — repoint the base URL, nothing to rewrite.
          </p>

          {/* proof strip — the three core claims as numbers */}
          <div
            className="pt-frame grid grid-cols-2 sm:grid-cols-4 mb-9"
            style={{ maxWidth: 760, gap: 1, background: 'var(--pt-800)' }}
          >
            {[
              { v: '98 ms', u: 'cold spawn' },
              { v: '22 ms', u: 'first exec, warm' },
              { v: '⅓', u: 'of E2B & Daytona’s price' },
              { v: '1 VM', u: 'per sandbox, own kernel' },
            ].map((s) => (
              <div key={s.u} className="px-5 py-4" style={{ background: 'var(--pt-950)' }}>
                <div className="pt-metal text-[19px] tabular-nums" style={{ fontWeight: 600 }}>{s.v}</div>
                <div className="text-[10.5px] mt-1 leading-snug" style={{ color: 'var(--pt-500)' }}>{s.u}</div>
              </div>
            ))}
          </div>

          <div className="pt-label mb-3" style={{ maxWidth: 760 }}>Get started</div>
          <div className="pt-frame" style={{ maxWidth: 760 }}>
            <InstallCode />
          </div>
        </section>

        {/* ── ISOLATION ────────────────────────────────────────────────── */}
        <section id="isolation" className="px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">Isolation</div>
          <h2 className="text-[22px] sm:text-[27px] leading-tight mb-2.5" style={{ color: 'var(--pt-200)', letterSpacing: '-0.01em' }}>
            The boundary is the <span className="pt-metal">hypervisor</span>, not a container runtime.
          </h2>
          <p className="text-[13px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 560 }}>
            Containers share the host kernel — one kernel bug and the walls are gone. Every
            Platinum sandbox boots its own kernel inside a Cloud Hypervisor microVM on stock
            KVM. The same isolation class the big clouds use to keep strangers apart.
          </p>

          <div
            className="pt-frame grid pt-feature-grid"
            style={{
              gridTemplateColumns: 'repeat(3, 1fr)',
              borderColor: 'var(--pt-800)',
              gap: 1,
              background: 'var(--pt-800)',
              maxWidth: 940,
            }}
          >
            {[
              { n: '01', t: 'Real isolation.',      b: 'One KVM microVM per sandbox, own kernel. A kernel exploit ends at the VM wall.' },
              { n: '02', t: 'No lateral movement.', b: 'No shared network. Nothing to port-scan, no path between tenants.' },
              { n: '03', t: 'Stock kernel.',        b: 'No custom modules, no out-of-tree drivers. Secure Boot stays on.' },
            ].map(c => (
              <div key={c.n} className="pt-cell">
                <div className="pt-cell-num">{c.n}</div>
                <div className="pt-cell-title">{c.t}</div>
                <div className="pt-cell-body">{c.b}</div>
              </div>
            ))}
          </div>
        </section>

        {/* ── FEATURES (3×2) ───────────────────────────────────────────── */}
        <section id="features" className="px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-8">Features</div>

          <div
            className="pt-frame grid pt-feature-grid"
            style={{
              gridTemplateColumns: 'repeat(3, 1fr)',
              borderColor: 'var(--pt-800)',
              gap: 1,
              background: 'var(--pt-800)',
            }}
          >
            {[
              { n: '01', t: 'Pause here, resume anywhere.', b: 'Stop in one region, resume in another. Memory and disk intact. 4 ms pause.' },
              { n: '02', t: 'Drop-in for E2B & Daytona.', b: 'Same calls, same templateID, /pause, /resume, /files/watch. Repoint the base URL.' },
              { n: '03', t: 'Agent-native.',             b: 'MCP server, llms.txt, OpenAPI 3.1, agent skill. One line into Claude Code, Cursor, Windsurf.' },
              { n: '04', t: 'Files and exec over the API.', b: 'Read, write, and watch the filesystem. Run any command, stream the output.' },
              { n: '05', t: 'Fork live VMs.',            b: 'Warm once, fork running copies in seconds. Built for RL rollouts and agent fleets.' },
              { n: '06', t: 'Add hosts in 5 seconds.',   b: 'One curl on fresh Ubuntu, self-registers. No Ansible. Scale out or self-host.' },
            ].map(c => (
              <div key={c.n} className="pt-cell">
                <div className="pt-cell-num">{c.n}</div>
                <div className="pt-cell-title">{c.t}</div>
                <div className="pt-cell-body">{c.b}</div>
              </div>
            ))}
          </div>
        </section>

        {/* ── ECONOMICS (interactive pricing vs the competition) ─────────── */}
        <section id="pricing" className="px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">Economics</div>
          <h2 className="text-[22px] sm:text-[27px] leading-tight mb-2.5" style={{ color: 'var(--pt-200)', letterSpacing: '-0.01em' }}>
            You&rsquo;re paying <span className="pt-metal">3×</span> too much for the same sandbox.
          </h2>
          <p className="text-[13px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 540 }}>
            Same per-second billing, same SDK calls — one real VM per sandbox at a third of
            E2B and Daytona&rsquo;s published rates. Move the sliders.
          </p>
          <Economics />
        </section>

        {/* ── FAQ (objection handling) ─────────────────────────────────── */}
        <section id="faq" className="px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">FAQ</div>
          <h2 className="text-[22px] sm:text-[27px] leading-tight mb-9" style={{ color: 'var(--pt-200)', letterSpacing: '-0.01em' }}>
            Still on the fence?
          </h2>

          <div className="pt-frame" style={{ maxWidth: 760 }}>
            {[
              {
                q: 'Is it really a third of the price?',
                a: 'Published list rates, Jul 2026: a 2 vCPU · 4 GB sandbox runs $0.055/hr on Platinum vs $0.166 on E2B and Daytona, $0.238 on Modal. Billed by the second, same as them. The math is on the sliders above.',
              },
              {
                q: 'Is it really as fast?',
                a: 'Cold spawn in 98 ms, first exec on a warm sandbox in 22 ms, /exec roundtrip in 4 ms. Measured server-side on production hardware — reproducible with the verify scripts in the repo.',
              },
              {
                q: 'How is a VM more secure than a container?',
                a: 'Containers share the host kernel — one kernel bug and the walls are gone. Each Platinum sandbox boots its own kernel in a Cloud Hypervisor microVM on stock KVM. A kernel exploit ends at the VM wall, and there is no network path between tenants.',
              },
              {
                q: 'Do I have to rewrite my code?',
                a: 'No. Platinum is a drop-in for the E2B and Daytona SDKs — same calls, same templateID, /pause, /resume, /files/watch. Repoint the base URL and you’re done.',
              },
              {
                q: 'Can I self-host it?',
                a: 'Yes. The whole product is ~22k lines and four binaries. One curl on fresh Ubuntu adds a host in five seconds — run it on your own metal, or scale out on ours.',
              },
            ].map((f, i) => (
              <div key={f.q} className={'px-6 py-5 ' + (i > 0 ? 'pt-frame-t' : '')} style={{ background: 'var(--pt-950)' }}>
                <div className="text-[13.5px] mb-1.5" style={{ color: 'var(--pt-100)' }}>{f.q}</div>
                <div className="text-[12.5px] leading-relaxed" style={{ color: 'var(--pt-500)' }}>{f.a}</div>
              </div>
            ))}
          </div>

          {/* built by Kortix — trust strip */}
          <div className="pt-frame flex flex-wrap items-baseline gap-x-2 gap-y-1 px-6 py-5" style={{ maxWidth: 760, marginTop: -1, background: 'var(--pt-950)' }}>
            <span className="text-[12.5px]" style={{ color: 'var(--pt-100)' }}>Built by Kortix.</span>
            <span className="text-[12.5px] leading-relaxed" style={{ color: 'var(--pt-500)' }}>
              We ran 3+ million sandboxes on incumbent providers and hit the cost ceiling.
              Platinum is the infrastructure we rebuilt for ourselves.{' '}
              <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="hover:text-white" style={{ color: 'var(--pt-300)' }}>kortix.com →</a>
            </span>
          </div>
        </section>

        {/* ── GET STARTED ──────────────────────────────────────────────── */}
        <section id="start" className="px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">Get started</div>
          <h2 className="text-[26px] sm:text-[33px] leading-[1.08] mb-3.5" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            Start building.
          </h2>
          <p className="text-[13.5px] leading-relaxed mb-10" style={{ color: 'var(--pt-500)', maxWidth: 540 }}>
            A drop-in for the E2B and Daytona SDKs. Same calls, no rewrite. Spin one up from the CLI, the SDK, or MCP.
          </p>
          <div className="grid sm:grid-cols-3" style={{ maxWidth: 940, borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {[
              { k: 'Cloud', t: 'Open the dashboard', b: 'Create a sandbox from the dashboard, CLI, or SDK.', href: '/dashboard#login', cta: 'Dashboard' },
              { k: 'Migrate', t: 'Switch in an afternoon', b: 'Point @platinum-dev/sdk at your E2B or Daytona code. Nothing to rewrite.', href: '/docs', cta: 'Read the docs' },
              { k: 'Enterprise', t: 'Talk to us', b: 'Volume pricing, dedicated hosts, GPUs, SLAs.', href: 'mailto:hello@platinum.dev', cta: 'Get in touch' },
            ].map((c) => (
              <a key={c.k} href={c.href} className="group block p-6 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
                <div className="pt-label mb-4" style={{ fontSize: 9.5 }}>{c.k}</div>
                <div className="text-[15px] mb-2" style={{ color: 'var(--pt-100)' }}>{c.t}</div>
                <div className="text-[12.5px] leading-relaxed mb-5" style={{ color: 'var(--pt-500)', minHeight: 52 }}>{c.b}</div>
                <div className="text-[12px] flex items-center gap-1.5" style={{ color: 'var(--pt-300)' }}>{c.cta}<span className="transition-transform group-hover:translate-x-1">→</span></div>
              </a>
            ))}
          </div>
        </section>

        {/* ── final CTA strip (links only, no headline) ────────────────── */}
        <section className="px-14 py-10 pt-frame-t flex flex-wrap items-center justify-between gap-3" style={{ fontSize: 12, color: 'var(--pt-500)' }}>
          <a href="/dashboard#login" className="pt-btn-primary">Open dashboard →</a>
          <div className="flex gap-5">
            <a className="hover:text-white" href="/docs">Docs</a>
            <a className="hover:text-white" href="/openapi.json">OpenAPI</a>
            <a className="hover:text-white" href="https://github.com/kubet/platinum/blob/main/DEPLOY.md">Deploy</a>
            <a className="hover:text-white" href="/dashboard">Dashboard</a>
            <a className="hover:text-white" href="/status">Status</a>
          </div>
        </section>
      </RightPane>
    </div>
  );
}
