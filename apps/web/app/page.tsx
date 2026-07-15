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
            The sandbox cloud for AI agents — every one isolated in a{' '}
            <strong className="pt-metal" style={{ fontWeight: 600 }}>real VM</strong>, billed by the second.
          </p>

          <p className="text-[13.5px] leading-relaxed" style={{ color: 'var(--pt-500)', maxWidth: 660, marginBottom: 22 }}>
            Stronger isolation than Daytona containers, the same microVM class as E2B and Fly — at a{' '}
            <strong className="pt-metal" style={{ fontWeight: 600 }}>third</strong> of their price, and a drop-in for their SDKs.
          </p>

          <div className="mb-4 text-[10px] uppercase tracking-[0.14em]" style={{ color: 'var(--pt-600)' }}>
            <span style={{ color: 'var(--pt-500)' }}>Replaces</span>&nbsp;&nbsp; Daytona · E2B · Modal Sandboxes · Fly Machines · self-hosted Firecracker
          </div>

          <p className="text-[12.5px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 660 }}>
            Already on E2B or Daytona? Repoint one base URL — your code runs unchanged.
          </p>

          <div className="pt-frame" style={{ maxWidth: 760 }}>
            <InstallCode />
          </div>
        </section>

        {/* ── FEATURES (3×3) ───────────────────────────────────────────── */}
        <section id="features" className="px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">Features</div>
          <h2 className="text-[22px] sm:text-[27px] leading-tight mb-2.5" style={{ color: 'var(--pt-200)', letterSpacing: '-0.01em' }}>
            <span className="pt-metal">A real VM</span> around every agent.
          </h2>
          <p className="text-[13px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 560 }}>
            Not a shared container, not a syscall filter — each sandbox is its own KVM microVM: the strongest isolation for untrusted agent code, with a drop-in SDK and per-second billing.
          </p>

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
              { n: '01', t: 'Real isolation.',           b: 'Every sandbox is its own microVM with its own kernel, fenced off by KVM in hardware. A kernel bug that would own a container never crosses the VM — untrusted agent code stays put.' },
              { n: '02', t: 'No lateral movement.',         b: 'Sandboxes share no network. The agent reaches the host over a private socket, so there is nothing to port-scan and no path from one tenant to the next.' },
              { n: '03', t: 'Stock kernel.',           b: 'No custom modules, no out-of-tree drivers, Secure Boot stays on. Nothing exotic to patch or audit, so your compliance story does not change.' },
              { n: '04', t: 'Pause here, resume anywhere.',    b: 'Stop a sandbox in one region and bring it back — memory and disk intact — in another. State follows the work across the fleet, so a lost host is not lost work. 4 ms to pause.' },
              { n: '05', t: 'Drop-in for E2B & Daytona.',               b: 'Keep your SDK. Same create call, same templateID, same /pause, /resume, /files/watch — repoint the base URL and you are on Platinum. No rewrite.' },
              { n: '06', t: 'Agent-native.',             b: 'MCP server, OpenAPI 3.1, llms.txt, and a drop-in skill. One line wires a sandbox into Claude Code, Cursor, or Windsurf — your agent drives it, no glue code.' },
              { n: '07', t: 'Move data, not JSON.',          b: 'Every sandbox mounts a shared folder backed by the host page cache. Push gigabytes of files in and out at disk speed instead of base64 over HTTP.' },
              { n: '08', t: 'Tamper-proof state.',         b: 'Every snapshot is cryptographically signed. On restore we verify it byte-for-byte — a tampered memory or disk image is rejected, not resumed.' },
              { n: '09', t: 'Add hosts in 5 seconds.',   b: 'Mint a token, pipe one install script into a fresh Ubuntu box, and it joins the fleet on its own. No Ansible, no runbook — scale out or self-host on your own metal.' },
            ].map(c => (
              <div key={c.n} className="pt-cell">
                <div className="pt-cell-num">{c.n}</div>
                <div className="pt-cell-title">{c.t}</div>
                <div className="pt-cell-body">{c.b}</div>
              </div>
            ))}
          </div>

          {/* what people actually run on it */}
          <div className="pt-label mt-10 mb-3">Built for</div>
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
              { t: 'Agent fleets.',     b: 'Thousands of concurrent sessions, each in its own VM. Idle agents pause to cheap storage and wake in about a second.' },
              { t: 'RL rollouts.',      b: 'Warm an environment once, then fork live copies in seconds. Every rollout isolated, billed by the second, discarded for free.' },
              { t: 'AI app previews.',  b: 'Every generated app runs in a real VM with a live URL. Sleeping sandboxes wake on the first request.' },
            ].map(c => (
              <div key={c.t} className="pt-cell" style={{ minHeight: 0 }}>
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
            <span className="pt-metal">One-third</span> the cost. Same SDK.
          </h2>
          <p className="text-[13px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 540 }}>
            One microVM per sandbox, billed by the second — a drop-in for the E2B and Daytona SDKs at a third of their price. Move the sliders.
          </p>
          <Economics />
        </section>

        {/* ── GET STARTED ──────────────────────────────────────────────── */}
        <section id="start" className="px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">Get started</div>
          <h2 className="text-[26px] sm:text-[33px] leading-[1.08] mb-3.5" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            Start building.
          </h2>
          <p className="text-[13.5px] leading-relaxed mb-10" style={{ color: 'var(--pt-500)', maxWidth: 540 }}>
            A drop-in for the E2B and Daytona SDKs — same calls, no rewrite. Spin one up from the CLI, the SDK, or MCP.
          </p>
          <div className="grid sm:grid-cols-3" style={{ maxWidth: 940, borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {[
              { k: 'Cloud', t: 'Open the dashboard', b: 'Create a sandbox from the dashboard, CLI, or SDK.', href: '/dashboard#login', cta: 'Dashboard' },
              { k: 'Migrate', t: 'Switch in an afternoon', b: 'Point @platinum-dev/sdk at your existing E2B or Daytona code. Same calls — nothing to rewrite.', href: '/docs', cta: 'Read the docs' },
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
