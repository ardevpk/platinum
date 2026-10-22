// Booting a sandbox in 400 ms. Sources: docs/FEATURES.md (warm-claim create,
// cold-boot create, warm pool refill by restore_clone ~50–100 ms vs ~1.1 s cold),
// docs/LIMITATIONS.md (definitions, the phase breakdown measured on one test host,
// the pool-exhaustion cliff), docs/stateful-fork-snapshots.md (stateful templates,
// cold-boot fallback).

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function PathDiagram() {
  const step = (x: number, y: number, w: number, label: string, sub: string, hot = false) => (
    <g>
      <rect x={x} y={y} width={w} height={48} fill="none" stroke={hot ? '#8b7bff' : LINE} />
      <text x={x + 10} y={y + 21} {...TB}>{label}</text>
      <text x={x + 10} y={y + 37} {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 186" role="img" aria-label="The warm path and the cold path of a create">
      {step(0, 24, 150, 'pool has a VM?', 'one DB transaction')}
      <text x={162} y={44} {...T}>yes · warm</text>
      <line x1={150} y1={48} x2={250} y2={48} stroke="#8b7bff" />
      {step(250, 24, 190, 'claim pre-booted VM', 're-own it, inject env', true)}
      <line x1={440} y1={48} x2={470} y2={48} stroke="#8b7bff" />
      {step(470, 24, 200, 'running', 'first command next', true)}
      <line x1={75} y1={72} x2={75} y2={118} stroke={LINE} />
      <text x={84} y={100} {...T}>no · cold</text>
      {step(0, 118, 140, 'reflink rootfs', 'no bytes copied')}
      {step(155, 118, 120, 'network', 'TAP device')}
      {step(290, 118, 165, 'Cloud Hypervisor', 'own kernel boots')}
      {step(470, 118, 200, 'agent answers', 'over vsock · running')}
    </svg>
  );
}

export default function ColdStart() {
  return (
    <>
      <p>
        Every sandbox is a full computer with its own kernel, run by Cloud Hypervisor: a stronger boundary than a container, which shares
        the host’s kernel. A real VM usually costs boot time. We promise a running sandbox about 400 ms after the create call, and most
        creates never boot a kernel at all.
      </p>
      <Short items={[
        'Most creates claim a VM booted ahead of demand, in one database transaction.',
        'Pools refill by restoring a snapshot, about 50–100 ms instead of about a second for a cold boot.',
        'When a pool runs dry, creates fall back to a real boot; that is the edge of the promise.',
      ]} />

      <H2 id="warm">Claim, don’t boot</H2>
      <p>
        Each host keeps a warm pool per template: VMs started ahead of demand, idle, owned by an internal account that is never listed or
        billed. A create that can use one re-owns it for your organization, injects your environment and returns. No hypervisor starts.
      </p>
      <p>
        The pool refills in the background with <code>restore_clone</code>: a host snapshots a ready VM once per template and restores new
        members from it, roughly 50 to 100 ms each. Clones of one snapshot share identical memory pages, so a full pool costs less RAM than
        its VMs added up.
      </p>
      <Fig caption="FIG. 1 — A create takes the warm path when the pool has a VM, and boots for real only when it does not.">
        <PathDiagram />
      </Fig>

      <H2 id="cold">The cold path</H2>
      <p>
        With an empty pool, the host clones the template’s root filesystem with a copy-on-write reflink, sets up a network interface, starts
        Cloud Hypervisor and waits for the in-VM agent to answer over vsock. Environment variables are written in before boot, so the first
        process sees them.
      </p>
      <p>
        A template can also be <strong>stateful</strong>: the build waits for your readiness check, then snapshots the running VM, memory
        included, so every sandbox resumes with your dev server or language server already up. If a memory restore fails, the create retries
        once as a cold boot and records the fallback in the sandbox’s metadata.
      </p>

      <H2 id="measure">How we measure</H2>
      <p>
        We keep three terms apart. <strong>Warm allocation</strong> claims a pool VM. A <strong>cold boot</strong> starts a hypervisor.{' '}
        <strong>First-exec ready</strong> runs from the create call to the first command returning, the number a user feels. On one test
        host, warm allocation took 14 ms at the median, a cold boot 98 ms, first-exec ready 22 ms, and a command round trip 4 ms. The 400 ms
        we quote is the end-to-end figure through the public API, network included.
      </p>
      <Code label="Terminal" lang="bash">{`
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'python3 -c "print(2+2)"'
`}</Code>

      <H2 id="cliff">Where the cliff is</H2>
      <p>
        A pool can run dry. When a burst drains a host’s pool, creates go through cold boot until it refills, and on the same test host
        throughput dropped from about 26 sandboxes a second to about one. Placement spreads a fleet across hosts so a burst draws on many pools
        at once, and prewarming templates on publish is behind a flag today.
      </p>
      <Call title="After the first boot">
        A sandbox rarely boots twice. <code>stop</code> saves memory where it can, so <code>start</code> resumes with processes intact, and{' '}
        <code>auto_stop_minutes</code> stops idle boxes for you.
      </Call>
    </>
  );
}
