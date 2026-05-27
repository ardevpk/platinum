// Platinum landing — split-screen, sharp edges, off-white metallic primary.
// Server component; interactive bits live in /_landing/* client components.

import './_landing/landing.css';
import LandingCtaProbe from './_landing/cta-probe';
import MetallicHex from './_landing/metallic-hex';
import RightPane from './_landing/right-pane';
import InstallCode from './_landing/install-code';

export default function Home() {
  return (
    <div className="landing-root" style={{ display: 'flex', minHeight: '100vh' }}>
      {/* ─────────────────────────── LEFT (fixed) ─────────────────────────── */}
      <aside
        className="pt-left pt-frame-r"
        style={{
          width: '42%',
          height: '100vh',
          position: 'sticky',
          top: 0,
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
        }}
      >
        {/* header strip: wordmark + Pt element badge */}
        <header
          className="pt-frame-b flex items-center justify-between px-6"
          style={{ height: 60, flexShrink: 0 }}
        >
          <a href="/" className="flex items-center gap-3">
            <span style={{ color: 'var(--pt-100)', fontSize: 18 }}>⬢</span>
            <span style={{ color: 'var(--pt-100)', letterSpacing: '0.22em', fontSize: 12 }}>
              PLATINUM
            </span>
          </a>
          {/* periodic-table-style element marker — element 78 is platinum */}
          <div className="pt-element" title="Platinum · element 78 · 195.08 u">
            <div className="pt-element-num">78</div>
            <div className="pt-element-sym">Pt</div>
            <div className="pt-element-mass">195.08</div>
          </div>
        </header>

        {/* the 3D piece — fills the empty space between header and body */}
        <MetallicHex />

        {/* body: pill + headline + CTAs */}
        <div className="px-8 pb-10 pt-2" style={{ flexShrink: 0 }}>
          {/* announcement pill */}
          <a
            href="/docs#persistence"
            className="pt-frame inline-flex items-center gap-3 mb-7"
            style={{ padding: '6px 12px 6px 10px', fontSize: 11 }}
          >
            <span style={{ color: 'var(--pt-purple)' }}>●</span>
            <span style={{ color: 'var(--pt-300)', letterSpacing: '0.04em' }}>New</span>
            <span style={{ color: 'var(--pt-700)' }}>·</span>
            <span style={{ color: 'var(--pt-200)' }}>Cross-host pause &amp; resume</span>
            <span style={{ color: 'var(--pt-500)' }}>→</span>
          </a>

          <h1
            className="pt-metal pt-sheen"
            style={{
              fontSize: 'clamp(36px, 4vw, 52px)',
              lineHeight: 1.0,
              letterSpacing: '-0.025em',
              fontWeight: 500,
              marginBottom: 18,
            }}
          >
            Hardware-isolated<br />
            sandboxes<br />
            for AI agents.
          </h1>

          <p
            style={{
              color: 'var(--pt-400)',
              fontSize: 13.5,
              lineHeight: 1.6,
              maxWidth: 440,
              marginBottom: 26,
            }}
          >
            One Cloud Hypervisor microVM per sandbox. KVM-backed. 14 ms warm-start.
            Drop-in for the E2B and Daytona SDKs.
          </p>

          <div className="flex gap-3 items-center">
            <a id="hero-cta-primary" href="/dashboard#login" className="pt-btn-primary">
              Get Started
            </a>
            <a id="hero-signup" href="/dashboard#signup" className="pt-btn-secondary hidden">
              Create account
            </a>
            <a href="https://github.com/kubet/platinum"
               className="pt-btn-secondary"
               style={{ background: 'transparent' }}>
              ↗ GitHub
            </a>
          </div>
        </div>

        {/* footer strip */}
        <footer
          className="pt-frame-t flex items-center justify-between px-6"
          style={{ height: 44, flexShrink: 0, fontSize: 11, color: 'var(--pt-500)' }}
        >
          <div className="flex gap-5">
            <a href="https://github.com/kubet/platinum/blob/main/SECURITY.md" className="hover:text-white" style={{ transition: 'color .12s' }}>Security</a>
            <a href="https://github.com/kubet/platinum/blob/main/docs/LIMITATIONS.md" className="hover:text-white">Limits</a>
            <a href="/llms.txt" className="hover:text-white">llms.txt</a>
            <a href="/openapi.json" className="hover:text-white">OpenAPI</a>
          </div>
          <div className="flex gap-4" style={{ color: 'var(--pt-600)' }}>
            <a href="https://github.com/kubet/platinum">github</a>
            <span>·</span>
            <span>Apache 2.0</span>
          </div>
        </footer>

        <LandingCtaProbe />
      </aside>

      {/* ───────────────────────── RIGHT (scrollable) ─────────────────────── */}
      <RightPane>
        {/* ── README ───────────────────────────────────────────────────── */}
        <section id="readme" className="px-12 py-14" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-5">README</div>

          <p style={{
            color: 'var(--pt-200)',
            fontSize: 22,
            lineHeight: 1.45,
            letterSpacing: '-0.012em',
            maxWidth: 720,
            marginBottom: 38,
          }}>
            Sandboxes that live <strong className="pt-metal" style={{ fontWeight: 600 }}>inside KVM</strong>.
            One Cloud Hypervisor microVM per sandbox — built for{' '}
            <strong className="pt-metal" style={{ fontWeight: 600 }}>consumer-scale agent fleets</strong>{' '}
            and the largest enterprise platforms.
          </p>

          {/* tabbed install code */}
          <div className="pt-corners pt-frame" style={{ maxWidth: 760 }}>
            <span className="pt-tick-bl" />
            <span className="pt-tick-br" />
            <InstallCode />
          </div>

          {/* "Built on" tech stack strip */}
          <div className="mt-14">
            <div className="pt-label mb-4">Built on</div>
            <div
              className="pt-frame flex flex-wrap items-center"
              style={{ background: 'var(--pt-900)', maxWidth: 760 }}
            >
              {['KVM', 'Cloud Hypervisor', 'virtio-fs', 'XFS reflink', 'Caddy', 'Bun', 'Postgres', 'Ed25519'].map(t => (
                <div
                  key={t}
                  className="pt-frame-r px-5 py-3"
                  style={{
                    fontSize: 11,
                    letterSpacing: '0.06em',
                    color: 'var(--pt-300)',
                    flex: '1 1 auto',
                    textAlign: 'center',
                  }}
                >
                  {t}
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── FEATURES (3×3) ───────────────────────────────────────────── */}
        <section id="features" className="px-12 py-14 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-2">Features</div>
          <h2 className="pt-metal mb-10" style={{ fontSize: 28, letterSpacing: '-0.018em', fontWeight: 500 }}>
            Every primitive, machined.
          </h2>

          <div
            className="pt-frame grid"
            style={{
              gridTemplateColumns: 'repeat(3, 1fr)',
              borderColor: 'var(--pt-800)',
              gap: 1,
              background: 'var(--pt-800)',
            }}
          >
            {[
              { n: '01', t: 'Real isolation.',           b: 'One CH microVM per sandbox. KVM is the boundary — kernel-CVE blast radius stops at the VM.' },
              { n: '02', t: 'vsock-only guest.',         b: 'In-VM agent listens on AF_VSOCK only. No TCP, no shared L2 between sandboxes.' },
              { n: '03', t: 'No kernel mods.',           b: 'Stock distro kernel. No DKMS, no out-of-tree drivers. Secure Boot on works fine.' },
              { n: '04', t: 'Cross-host by default.',    b: 'Pause in PAR1, resume in PAR2. S3 CAS for memory + rootfs. 4 ms pause window.' },
              { n: '05', t: 'API parity.',               b: 'Drop-in for the E2B and Daytona SDKs. Same templateID body, /pause, /resume, /files/watch.' },
              { n: '06', t: 'Agent-native.',             b: 'MCP server, llms.txt, OpenAPI 3.1, agent skill. One line into Claude Code, Cursor, Windsurf.' },
              { n: '07', t: 'virtio-fs share.',          b: 'Every sandbox gets /mnt/dnah-share. Bulk file transfer through host page cache, not JSON.' },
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

        {/* ── BENCHMARKS (perf + lifecycle) ────────────────────────────── */}
        <section id="benchmarks" className="px-12 py-14 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-2">Benchmarks</div>
          <h2 className="pt-metal mb-3" style={{ fontSize: 28, letterSpacing: '-0.018em', fontWeight: 500 }}>
            Production numbers.
          </h2>
          <p className="mb-8" style={{ color: 'var(--pt-400)', fontSize: 13, maxWidth: 620, lineHeight: 1.6 }}>
            Measured on 3-host fr-par bare-metal cluster (Intel Xeon Gold, 256 GiB RAM, NVMe XFS).
            Warm pool of 50 microVMs per host. p50 from 10k runs; p95 from 1k.
          </p>

          <div className="pt-frame overflow-x-auto" style={{ maxWidth: 880 }}>
            <table className="w-full" style={{ fontSize: 13 }}>
              <thead>
                <tr style={{ background: 'var(--pt-900)' }}>
                  <th className="pt-frame-b px-5 py-3 text-left"  style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>Path</th>
                  <th className="pt-frame-b px-5 py-3 text-left"  style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>What&apos;s happening</th>
                  <th className="pt-frame-b px-5 py-3 text-right" style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>P50</th>
                  <th className="pt-frame-b px-5 py-3 text-right" style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>P95</th>
                </tr>
              </thead>
              <tbody style={{ color: 'var(--pt-300)' }}>
                {[
                  { p: 'Warm allocation',         w: 'Pool claim — Postgres row flip, no spawn',         p50: '14 ms',   p95: '24 ms' },
                  { p: 'Cold spawn',              w: 'Reflink rootfs · TAP · CH boot · vsock RPC up',    p50: '98 ms',   p95: '313 ms' },
                  { p: 'First exec (warm)',       w: 'create → exec returning exit 0',                   p50: '22 ms',   p95: '39 ms' },
                  { p: '/exec roundtrip',         w: 'Framed-JSON RPC over vsock',                       p50: '4 ms',    p95: '5 ms' },
                  { p: 'Resume from stop-snap',   w: 'Memory + disk restore, identity preserved',        p50: '309 ms',  p95: '—' },
                  { p: 'Restore signed snapshot', w: 'Ed25519 verify · CH --restore · resume',           p50: '1.0 s',   p95: '—' },
                  { p: 'Fork',                    w: 'Snapshot + clone in one call',                     p50: '66 ms',   p95: '—' },
                  { p: 'Sequential throughput',   w: '100× create+delete, pool refills',                 p50: '26.3 /s', p95: '—' },
                ].map(r => (
                  <tr key={r.p} style={{ borderTop: '1px solid var(--pt-850)' }}>
                    <td className="px-5 py-3" style={{ color: 'var(--pt-200)' }}>{r.p}</td>
                    <td className="px-5 py-3" style={{ color: 'var(--pt-500)', fontSize: 12 }}>{r.w}</td>
                    <td className="px-5 py-3 text-right pt-metal" style={{ fontWeight: 500 }}>{r.p50}</td>
                    <td className="px-5 py-3 text-right" style={{ color: 'var(--pt-400)' }}>{r.p95}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="pt-label mt-12 mb-3">Lifecycle</div>
          <div className="pt-frame overflow-x-auto" style={{ maxWidth: 880 }}>
            <table className="w-full" style={{ fontSize: 13 }}>
              <thead>
                <tr style={{ background: 'var(--pt-900)' }}>
                  <th className="pt-frame-b px-5 py-3 text-left"  style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>type</th>
                  <th className="pt-frame-b px-5 py-3 text-right" style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>auto-stop</th>
                  <th className="pt-frame-b px-5 py-3 text-right" style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>auto-archive</th>
                  <th className="pt-frame-b px-5 py-3 text-right" style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>auto-delete</th>
                  <th className="pt-frame-b px-5 py-3 text-left"  style={{ fontSize: 10, letterSpacing: '0.16em', color: 'var(--pt-500)' }}>use for</th>
                </tr>
              </thead>
              <tbody style={{ color: 'var(--pt-300)' }}>
                <tr style={{ borderTop: '1px solid var(--pt-850)' }}>
                  <td className="px-5 py-3"><code style={{ color: 'var(--pt-purple)' }}>persistent</code> <span style={{ color: 'var(--pt-600)', fontSize: 11, marginLeft: 6 }}>(default)</span></td>
                  <td className="px-5 py-3 text-right" style={{ color: 'var(--pt-600)' }}>0</td>
                  <td className="px-5 py-3 text-right" style={{ color: 'var(--pt-600)' }}>0</td>
                  <td className="px-5 py-3 text-right" style={{ color: 'var(--pt-600)' }}>0</td>
                  <td className="px-5 py-3" style={{ color: 'var(--pt-400)' }}>Long-lived dev workspaces — never auto-anything.</td>
                </tr>
                <tr style={{ borderTop: '1px solid var(--pt-850)' }}>
                  <td className="px-5 py-3"><code style={{ color: 'var(--pt-purple)' }}>ephemeral</code></td>
                  <td className="px-5 py-3 text-right pt-metal" style={{ fontWeight: 500 }}>15 min</td>
                  <td className="px-5 py-3 text-right pt-metal" style={{ fontWeight: 500 }}>7 d</td>
                  <td className="px-5 py-3 text-right pt-metal" style={{ fontWeight: 500 }}>30 d</td>
                  <td className="px-5 py-3" style={{ color: 'var(--pt-400)' }}>Agent runs, CI jobs, throwaway compute.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* ── ARCHITECTURE ─────────────────────────────────────────────── */}
        <section id="architecture" className="px-12 py-14 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-label mb-2">Architecture</div>
          <h2 className="pt-metal mb-3" style={{ fontSize: 28, letterSpacing: '-0.018em', fontWeight: 500 }}>
            Four planes into the guest.
          </h2>
          <p className="mb-8" style={{ color: 'var(--pt-400)', fontSize: 13, maxWidth: 620, lineHeight: 1.6 }}>
            Control RPC on vsock. Bulk files on virtio-fs. Block on virtio-blk. Network on virtio-net.
            Each plane is independently auditable.
          </p>

          <div className="pt-frame p-4 sm:p-6" style={{ background: 'var(--pt-900)', maxWidth: 1080, overflowX: 'auto' }}>
            <svg
              viewBox="0 0 1100 720"
              className="w-full h-auto"
              style={{ minWidth: 720 }}
              xmlns="http://www.w3.org/2000/svg"
              fontFamily="JetBrains Mono, ui-monospace, Menlo, monospace"
            >
              <defs>
                <marker id="lp-purple"  viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#a78bfa"/></marker>
                <marker id="lp-cyan"    viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#22d3ee"/></marker>
                <marker id="lp-amber"   viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#f59e0b"/></marker>
                <marker id="lp-emerald" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#34d399"/></marker>
                <marker id="lp-zinc"    viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#71717a"/></marker>
              </defs>

              {/* CLIENT */}
              <g>
                <rect x="40" y="40" width="220" height="92" fill="#0a0a0c" stroke="#27272a"/>
                <text x="56" y="62"  fill="#71717a" fontSize="10" letterSpacing="1.2">CLIENT</text>
                <text x="56" y="88"  fill="#e4e4e7" fontSize="14">SDK · CLI · MCP</text>
                <text x="56" y="110" fill="#a1a1aa" fontSize="11">curl · @platinum/sdk · skill</text>
              </g>
              {/* CONTROL PLANE */}
              <g>
                <rect x="640" y="40" width="420" height="200" fill="#0a0a0c" stroke="#27272a"/>
                <text x="656"  y="62"  fill="#71717a" fontSize="10" letterSpacing="1.2">CONTROL PLANE</text>
                <text x="1044" y="62"  fill="#52525b" fontSize="10" textAnchor="end">CP BOX</text>
                <text x="656"  y="92"  fill="#a78bfa" fontSize="14">Caddy</text>
                <text x="710"  y="92"  fill="#71717a" fontSize="12">:443</text>
                <text x="752"  y="92"  fill="#52525b" fontSize="12">→</text>
                <text x="772"  y="92"  fill="#a78bfa" fontSize="14">Bun</text>
                <text x="810"  y="92"  fill="#71717a" fontSize="12">:3000</text>
                <text x="676"  y="118" fill="#a1a1aa" fontSize="12">scheduler · warm pool · reconciler</text>
                <text x="676"  y="138" fill="#a1a1aa" fontSize="12">billing · audit · webhook retry</text>
                <text x="676"  y="158" fill="#a1a1aa" fontSize="12">snapshot signer <tspan fill="#52525b">(Ed25519)</tspan></text>
                <line x1="656" y1="178" x2="1044" y2="178" stroke="#1a1a1d"/>
                <text x="656" y="200" fill="#fafafa" fontSize="13">Postgres</text>
                <text x="724" y="200" fill="#71717a" fontSize="11">— orgs · sandboxes · audit · billing</text>
                <text x="656" y="222" fill="#52525b" fontSize="10.5">single source of truth</text>
              </g>
              <path d="M 260 86 C 380 86, 540 86, 640 86" stroke="#a78bfa" strokeWidth="1.5" fill="none" markerEnd="url(#lp-purple)"/>
              <text x="450" y="76" fill="#a78bfa" fontSize="11" textAnchor="middle">HTTPS · Bearer · cookie session</text>

              {/* SANDBOX HOST */}
              <g>
                <rect x="40" y="290" width="1020" height="200" fill="#0a0a0c" stroke="#27272a"/>
                <text x="56"   y="312" fill="#71717a" fontSize="10" letterSpacing="1.2">SANDBOX HOST</text>
                <text x="1044" y="312" fill="#52525b" fontSize="10" textAnchor="end">BARE METAL · KVM · STOCK KERNEL</text>

                <rect x="56" y="330" width="280" height="140" fill="#08080a" stroke="#1a1a1d"/>
                <text x="68" y="350" fill="#22d3ee" fontSize="12">edge-proxy</text>
                <text x="140" y="350" fill="#52525b" fontSize="11">:80</text>
                <text x="68" y="372" fill="#a1a1aa" fontSize="11">&lt;port&gt;-&lt;sbx&gt;.&lt;host&gt;.nip.io</text>
                <text x="68" y="390" fill="#52525b" fontSize="11">HMAC token · auto-resume</text>
                <line x1="68" y1="404" x2="324" y2="404" stroke="#18181b"/>
                <text x="68" y="424" fill="#22d3ee" fontSize="12">virtiofsd</text>
                <text x="68" y="442" fill="#a1a1aa" fontSize="11">per-sandbox · exports</text>
                <text x="68" y="458" fill="#a1a1aa" fontSize="11">&lt;jail&gt;/share via virtio-fs</text>

                <rect x="356" y="330" width="404" height="140" fill="#08080a" stroke="#1a1a1d"/>
                <text x="368" y="350" fill="#a78bfa" fontSize="12">host-agent</text>
                <text x="438" y="350" fill="#52525b" fontSize="11">(Go, root)</text>
                <text x="368" y="372" fill="#a1a1aa" fontSize="11">▸ spawns cloud-hypervisor per sandbox</text>
                <text x="368" y="390" fill="#a1a1aa" fontSize="11">▸ TAP/IP allocator on dnah-br0 (10.42/16)</text>
                <text x="368" y="408" fill="#a1a1aa" fontSize="11">▸ XFS reflink rootfs · KSM dedup · S3 archive</text>
                <text x="368" y="426" fill="#a1a1aa" fontSize="11">▸ vsock-rpc proxy :18048 (TLS+mTLS+bearer)</text>
                <text x="368" y="444" fill="#a1a1aa" fontSize="11">▸ /v1/share/* — direct host FS ops, no vsock</text>
                <text x="368" y="462" fill="#a1a1aa" fontSize="11">▸ GPU VFIO passthrough · hot volume attach</text>

                <rect x="780" y="330" width="262" height="140" fill="#08080a" stroke="#7c3aed"/>
                <text x="792"  y="350" fill="#c4b5fd" fontSize="12">CH microVM</text>
                <text x="1030" y="350" fill="#52525b" fontSize="10" textAnchor="end">per sandbox</text>
                <text x="792" y="372" fill="#a78bfa" fontSize="11">invm-agent</text>
                <text x="868" y="372" fill="#52525b" fontSize="10">(Go, 2.8 MB)</text>
                <text x="792" y="390" fill="#71717a" fontSize="10.5">listens on AF_VSOCK :18047</text>
                <line x1="792" y1="402" x2="1030" y2="402" stroke="#18181b"/>
                <text x="792" y="420" fill="#22d3ee" fontSize="11">/mnt/dnah-share</text>
                <text x="906" y="420" fill="#52525b" fontSize="10">virtio-fs</text>
                <text x="792" y="438" fill="#f59e0b" fontSize="11">/dev/vda</text>
                <text x="858" y="438" fill="#52525b" fontSize="10">virtio-blk · rootfs</text>
                <text x="792" y="456" fill="#34d399" fontSize="11">eth0</text>
                <text x="828" y="456" fill="#52525b" fontSize="10">virtio-net · 10.42.X.Y</text>
              </g>

              <path d="M 850 240 L 850 290" stroke="#71717a" strokeWidth="1.5" fill="none" markerEnd="url(#lp-zinc)"/>
              <text x="858" y="270" fill="#a1a1aa" fontSize="11">mTLS · bearer · nft allowlist</text>

              <path d="M 760 372 L 780 372" stroke="#a78bfa" strokeWidth="1.5" fill="none" markerEnd="url(#lp-purple)"/>
              <path d="M 760 420 L 780 420" stroke="#22d3ee" strokeWidth="1.5" fill="none" markerEnd="url(#lp-cyan)"/>
              <path d="M 760 438 L 780 438" stroke="#f59e0b" strokeWidth="1.5" fill="none" markerEnd="url(#lp-amber)"/>
              <path d="M 760 456 L 780 456" stroke="#34d399" strokeWidth="1.5" fill="none" markerEnd="url(#lp-emerald)"/>

              <g transform="translate(40, 540)">
                <text x="0" y="0" fill="#71717a" fontSize="10" letterSpacing="1.2">FOUR PLANES INTO THE GUEST</text>
                <g transform="translate(0, 24)">
                  <rect width="248" height="120" fill="#0a0a0c" stroke="#1a1a1d"/>
                  <line x1="0" y1="0" x2="0" y2="120" stroke="#a78bfa" strokeWidth="3"/>
                  <text x="14" y="22"  fill="#a78bfa" fontSize="12">control RPC</text>
                  <text x="14" y="42"  fill="#a1a1aa" fontSize="11">AF_VSOCK :18047 · framed-JSON</text>
                  <text x="14" y="60"  fill="#a1a1aa" fontSize="11">exec · stat · sessions · snapshot</text>
                  <text x="14" y="78"  fill="#52525b" fontSize="10.5">~4 ms roundtrip · no TCP</text>
                </g>
                <g transform="translate(258, 24)">
                  <rect width="248" height="120" fill="#0a0a0c" stroke="#1a1a1d"/>
                  <line x1="0" y1="0" x2="0" y2="120" stroke="#22d3ee" strokeWidth="3"/>
                  <text x="14" y="22"  fill="#22d3ee" fontSize="12">bulk file</text>
                  <text x="14" y="42"  fill="#a1a1aa" fontSize="11">virtio-fs · /mnt/dnah-share</text>
                  <text x="14" y="60"  fill="#a1a1aa" fontSize="11">host page cache · zero JSON</text>
                  <text x="14" y="78"  fill="#52525b" fontSize="10.5">works while VM is paused</text>
                </g>
                <g transform="translate(516, 24)">
                  <rect width="248" height="120" fill="#0a0a0c" stroke="#1a1a1d"/>
                  <line x1="0" y1="0" x2="0" y2="120" stroke="#f59e0b" strokeWidth="3"/>
                  <text x="14" y="22"  fill="#f59e0b" fontSize="12">block storage</text>
                  <text x="14" y="42"  fill="#a1a1aa" fontSize="11">virtio-blk · /dev/vd&#123;a,b,c…&#125;</text>
                  <text x="14" y="60"  fill="#a1a1aa" fontSize="11">XFS reflink · O(1) clone</text>
                  <text x="14" y="78"  fill="#52525b" fontSize="10.5">live add-disk for hot volumes</text>
                </g>
                <g transform="translate(774, 24)">
                  <rect width="246" height="120" fill="#0a0a0c" stroke="#1a1a1d"/>
                  <line x1="0" y1="0" x2="0" y2="120" stroke="#34d399" strokeWidth="3"/>
                  <text x="14" y="22"  fill="#34d399" fontSize="12">network</text>
                  <text x="14" y="42"  fill="#a1a1aa" fontSize="11">virtio-net · dnah-br0</text>
                  <text x="14" y="60"  fill="#a1a1aa" fontSize="11">10.42.0.0/16 · nft egress per sbx</text>
                  <text x="14" y="78"  fill="#52525b" fontSize="10.5">cross-sandbox L2 drop</text>
                </g>
              </g>
            </svg>
          </div>
        </section>

        {/* ── CTA strip + footer ───────────────────────────────────────── */}
        <section id="cta" className="px-12 py-14 pt-frame-t pt-corners" style={{ scrollMarginTop: 60 }}>
          <span className="pt-tick-bl" />
          <span className="pt-tick-br" />
          <h2 className="pt-metal mb-3" style={{ fontSize: 36, letterSpacing: '-0.02em', fontWeight: 500 }}>
            Run your first sandbox in 60 seconds.
          </h2>
          <p style={{ color: 'var(--pt-400)', fontSize: 13.5, maxWidth: 540, marginBottom: 26, lineHeight: 1.6 }}>
            Apache 2.0. Self-hostable. Free tier on the managed cloud — no card needed.
          </p>
          <div className="flex gap-3 items-center mb-12">
            <a href="/dashboard#login" className="pt-btn-primary">Open dashboard →</a>
            <a href="/docs/quickstart" className="pt-btn-secondary">Read the quickstart</a>
          </div>

          <div className="pt-frame-t pt-4 flex flex-wrap items-center justify-between gap-3" style={{ fontSize: 11, color: 'var(--pt-500)' }}>
            <div>Platinum · Apache 2.0 · <a className="hover:text-white" href="https://github.com/kubet/platinum">github.com/kubet/platinum</a></div>
            <div className="flex gap-5">
              <a className="hover:text-white" href="/docs">Docs</a>
              <a className="hover:text-white" href="/openapi.json">OpenAPI</a>
              <a className="hover:text-white" href="https://github.com/kubet/platinum/blob/main/DEPLOY.md">Deploy</a>
              <a className="hover:text-white" href="/dashboard">Dashboard</a>
            </div>
          </div>
        </section>
      </RightPane>
    </div>
  );
}
