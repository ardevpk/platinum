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
            marginBottom: 40,
          }}>
            Compute units that live <strong className="pt-metal" style={{ fontWeight: 600 }}>inside KVM</strong> — built for{' '}
            <strong className="pt-metal" style={{ fontWeight: 600 }}>consumer-scale agent fleets</strong>{' '}
            and the largest enterprise platforms.
          </p>

          <div className="pt-frame" style={{ maxWidth: 760 }}>
            <InstallCode />
          </div>
        </section>

        {/* ── FEATURES (3×3) ───────────────────────────────────────────── */}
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
              { n: '01', t: 'Real isolation.',           b: 'One CH microVM per compute unit. KVM is the boundary — kernel-CVE blast radius stops at the VM.' },
              { n: '02', t: 'vsock-only guest.',         b: 'In-VM agent listens on AF_VSOCK only. No TCP, no shared L2 between compute units.' },
              { n: '03', t: 'No kernel mods.',           b: 'Stock distro kernel. No DKMS, no out-of-tree drivers. Secure Boot on works fine.' },
              { n: '04', t: 'Cross-host by default.',    b: 'Pause in PAR1, resume in PAR2. S3 CAS for memory + rootfs. 4 ms pause window.' },
              { n: '05', t: 'API parity.',               b: 'Drop-in for the E2B and Daytona SDKs. Same templateID body, /pause, /resume, /files/watch.' },
              { n: '06', t: 'Agent-native.',             b: 'MCP server, llms.txt, OpenAPI 3.1, agent skill. One line into Claude Code, Cursor, Windsurf.' },
              { n: '07', t: 'virtio-fs share.',          b: 'Every compute unit gets /mnt/pt-share. Bulk file transfer through host page cache, not JSON.' },
              { n: '08', t: 'Signed snapshots.',         b: 'Ed25519 over (sandbox_id, snapshot_id, manifest_hash, size, ts). Restore rejects tampered.' },
              { n: '09', t: 'Add hosts in 5 seconds.',   b: 'Mint a bootstrap token, run curl /install.sh | sudo bash on Ubuntu. Self-registers. No Ansible.' },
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
            <span className="pt-metal">One-third</span> the cost. Same SDK.
          </h2>
          <p className="text-[13px] leading-relaxed mb-9" style={{ color: 'var(--pt-500)', maxWidth: 540 }}>
            A Cloud Hypervisor microVM per sandbox, priced at the metal — a drop-in for the E2B and Daytona SDKs. Move the sliders.
          </p>
          <Economics />
        </section>

        {/* ── GET STARTED · cloud / self-host / enterprise ─────────────── */}
        <section id="start" className="px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-3">Get started</div>
          <h2 className="text-[26px] sm:text-[33px] leading-[1.08] mb-3.5" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            <span className="pt-metal">Bare-metal</span> sandboxes.<br className="hidden sm:block" /> Your cloud, or ours.
          </h2>
          <p className="text-[13.5px] leading-relaxed mb-10" style={{ color: 'var(--pt-500)', maxWidth: 540 }}>
            A Cloud Hypervisor microVM per sandbox on real hardware — a drop-in for the E2B and Daytona SDKs, at a third of the price. Run it on our cloud, or self-host the whole stack. Apache 2.0.
          </p>
          <div className="grid sm:grid-cols-3" style={{ maxWidth: 940, borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {[
              { k: 'Cloud', t: 'Start building', b: 'A sandbox in ~100 ms. First credits on us — no card to try.', href: '/dashboard#signup', cta: 'Open dashboard' },
              { k: 'Self-host', t: 'Run it yourself', b: 'The full control plane + host agent. Your metal, your data.', href: 'https://github.com/kubet/platinum', cta: 'GitHub · Apache 2.0' },
              { k: 'Enterprise', t: 'Talk to us', b: 'Dedicated hosts, GPUs, volume pricing, SLAs, on-prem.', href: 'mailto:founders@platinum.dev', cta: 'founders@platinum.dev' },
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
