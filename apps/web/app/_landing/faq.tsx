// FAQ — after PRICING (user-approved structure). Native <details>/<summary>
// accordion: zero JS, accessible, sharp platinum styling via landing.css
// (.pt-faq*). QA is exported as plain strings so page.tsx can mirror it into
// FAQPage JSON-LD — keep the two in sync by construction, never fork the copy.
// Every answer is doc-grounded (billing.md, sandboxes.md, config REGISTRY,
// DEPLOY.md) — no claims we don't ship.

export const FAQ_ITEMS: { q: string; a: string; link?: { href: string; label: string } }[] = [
  {
    q: 'What exactly is a Platinum sandbox?',
    a: 'A real, hardware-isolated microVM — its own kernel, disk, and network, not a container. It boots in about 400 ms, and you drive it from the TypeScript or Python SDK, the pt CLI, the REST API, or the dashboard.',
  },
  {
    q: 'How does billing work?',
    a: 'Per-second, only while a sandbox runs: $0.0168 per vCPU-hour plus $0.0054 per GB of RAM-hour. A stopped sandbox costs at most its disk ($0.026 per GB-month). Prepaid credits, no subscription — new accounts get $10 free.',
  },
  {
    q: 'How can it cost a third of the other sandbox clouds?',
    a: 'Platinum is Kortix Web Services: this is the infrastructure that runs Kortix in production today, on our own capacity-packed bare metal. We pay for it anyway — productizing it means you get the same economics instead of a hyperscaler markup.',
  },
  {
    q: 'Can I migrate from my current provider?',
    a: 'Yes — any Docker image becomes a bootable template, and the SDK shapes will feel familiar. We subsidize all migration costs and take over your existing contract when you move.',
    link: { href: '/contact', label: 'Talk to us about migrating →' },
  },
  {
    q: 'How big can a sandbox be — and how many can I run?',
    a: 'Up to 16 vCPU, 32 GB RAM, and 100 GB disk per sandbox. Hundreds of concurrent sandboxes per org out of the box, and more by arrangement — the fleet is capacity-aware, not artificially capped.',
  },
  {
    q: 'Do sandboxes keep their state?',
    a: 'Yes. Stop a sandbox and resume it later exactly where it was; snapshot a running box and fork identical copies on demand. Long-stopped sandboxes are archived to durable storage and resume from there — state is never silently deleted.',
  },
  {
    q: 'Can I self-host Platinum?',
    a: 'The platform is source-available on GitHub with a documented self-host path — control plane, host agent, and bootstrap scripts included. Run it on your own metal, or let us run it for you.',
    link: { href: 'https://github.com/kortix-ai/platinum', label: 'github.com/kortix-ai/platinum →' },
  },
];

export default function Faq() {
  return (
    <div style={{ maxWidth: 760 }}>
      {FAQ_ITEMS.map((f) => (
        <details key={f.q} className="pt-faq pt-frame-b">
          <summary className="pt-faq-q">
            <span>{f.q}</span>
            <span className="pt-faq-mark" aria-hidden>+</span>
          </summary>
          <div className="pt-faq-a">
            {f.a}
            {f.link && (
              <>
                {' '}
                <a href={f.link.href} style={{ color: 'var(--pt-100)', textDecoration: 'underline', textUnderlineOffset: 3 }}>
                  {f.link.label}
                </a>
              </>
            )}
          </div>
        </details>
      ))}
    </div>
  );
}
