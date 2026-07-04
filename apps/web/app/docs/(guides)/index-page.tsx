// The /docs landing — a designed page, not a rendered markdown file.
// Machined-metal directory: engraved section labels, hairline cards with
// corner ticks, one purple accent per card. Server component, zero JS.
import Link from 'next/link';

const START = [
  {
    href: '/docs/quickstart',
    k: '01',
    title: 'Quickstart',
    desc: 'API key → running sandbox → first exec, in under a minute.',
  },
  {
    href: '/docs/auth',
    k: '02',
    title: 'Authentication',
    desc: 'Mint API keys, bearer format, org scoping.',
  },
  {
    href: '/docs/api',
    k: '03',
    title: 'API Reference',
    desc: 'Every endpoint, with a live request playground.',
  },
];

const SECTIONS: { label: string; items: { href: string; title: string; desc: string }[] }[] = [
  {
    label: 'Compute',
    items: [
      { href: '/docs/sandboxes', title: 'Sandboxes', desc: 'Create, lifecycle, fork, autostop — the core unit.' },
      { href: '/docs/exec-files', title: 'Exec & Files', desc: 'Run commands, code interpreter, full file API, watch.' },
      { href: '/docs/networking', title: 'Networking', desc: 'Preview URLs, exposed ports, egress control.' },
      { href: '/docs/persistence', title: 'Persistence', desc: 'Pause/resume, snapshots, what survives what.' },
      { href: '/docs/virtio-fs', title: 'virtio-fs Share', desc: 'Bulk file transfer that bypasses the RPC path.' },
    ],
  },
  {
    label: 'Build',
    items: [
      { href: '/docs/templates', title: 'Templates', desc: 'Bake your own images — packages, files, defaults.' },
      { href: '/docs/runtimes', title: 'Runtimes', desc: 'What each base runtime ships and when to pick it.' },
      { href: '/docs/stateful-templates', title: 'Stateful Templates', desc: 'Boot from a warmed, pre-initialized state.' },
    ],
  },
  {
    label: 'Integrate',
    items: [
      { href: '/docs/agents', title: 'AI Agents', desc: 'MCP server, agent skills, tool-use patterns.' },
      { href: '/docs/sdks', title: 'SDKs & CLI', desc: 'TypeScript, Python, and the pt command line.' },
      { href: '/docs/webhooks', title: 'Webhooks', desc: 'Signed lifecycle events pushed to your endpoint.' },
      { href: '/docs/git', title: 'Git in Sandboxes', desc: 'Clone, commit, push from inside the guest.' },
    ],
  },
];

export function DocsIndex() {
  return (
    <main className="pt-index">
      <header className="pt-index-hero">
        <div className="pt-index-eyebrow">Documentation</div>
        <h1 className="pt-index-title">
          Hardware-isolated sandboxes,
          <br />
          <span className="pt-metal-text">documented like an instrument.</span>
        </h1>
        <p className="pt-index-lede">
          Cloud Hypervisor microVMs on bare metal. Boot in seconds, exec anything,
          persist everything. Every page here is verified against the running system.
        </p>
      </header>

      <div className="pt-index-start">
        {START.map((c) => (
          <Link key={c.href} href={c.href} className="pt-card pt-card-start">
            <span className="pt-card-k">{c.k}</span>
            <span className="pt-card-title">{c.title}</span>
            <span className="pt-card-desc">{c.desc}</span>
            <span className="pt-card-arrow" aria-hidden>
              →
            </span>
          </Link>
        ))}
      </div>

      {SECTIONS.map((s) => (
        <section key={s.label} className="pt-index-section">
          <div className="pt-index-label">
            <span>{s.label}</span>
            <span className="pt-index-rule" aria-hidden />
          </div>
          <div className="pt-index-grid">
            {s.items.map((c) => (
              <Link key={c.href} href={c.href} className="pt-card">
                <span className="pt-card-title">{c.title}</span>
                <span className="pt-card-desc">{c.desc}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </main>
  );
}
