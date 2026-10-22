// Booting a microVM in 400 ms. Sources: docs/FEATURES.md (warm-claim create,
// cold-boot create, warm pool refill by restore_clone ~50–100 ms vs ~1.1 s
// cold), docs/LIMITATIONS.md (definitions and the phase breakdown measured on
// one test host, plus the pool-exhaustion cliff), docs/stateful-fork-
// snapshots.md (stateful templates, cold-boot fallback), docs/templates.md.

import { Call, Code, Fig, H2, T, TB } from './prose';

function PathDiagram() {
  const step = (x: number, y: number, w: number, label: string, sub: string, hot = false) => (
    <g>
      <rect x={x} y={y} width={w} height={46} fill="#0b0b0d" stroke={hot ? '#8b7bff' : '#34343b'} />
      <text x={x + 10} y={y + 19} {...TB}>{label}</text>
      <text x={x + 10} y={y + 35} {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 200" role="img" aria-label="Warm path and cold path of a sandbox create">
      <text x={0} y={16} {...T}>POST /v1/sandboxes</text>
      {step(0, 30, 150, 'pool has a VM?', 'one DB transaction')}
      <text x={170} y={50} {...T}>yes · warm</text>
      {step(250, 30, 190, 'claim pre-booted VM', 're-own row, inject env', true)}
      {step(470, 30, 200, 'running', 'first exec ~ms later', true)}
      <text x={20} y={104} {...T}>no · cold</text>
      {step(0, 120, 120, 'reflink rootfs', 'from template')}
      {step(135, 120, 110, 'set up TAP', 'network')}
      {step(260, 120, 190, 'start Cloud Hypervisor', 'own kernel boots')}
      {step(470, 120, 200, 'agent answers on vsock', 'running')}
      <g stroke="#55555c" strokeWidth={1} fill="none">
        <path d="M150 53 H250" /><path d="M440 53 H470" /><path d="M75 76 V120" />
        <path d="M120 143 H135" /><path d="M245 143 H260" /><path d="M450 143 H470" />
      </g>
    </svg>
  );
}

export default function ColdStart() {
  return (
    <>
      <H2 id="what">What a sandbox is</H2>
      <p>
        Every Platinum sandbox is a microVM run by <strong>Cloud Hypervisor</strong>, with its own guest kernel, its own root
        filesystem and its own network interface. That is a stronger boundary than a container, which shares the host’s kernel with
        every other tenant. The cost of a real VM is usually time: booting a kernel, mounting a disk, bringing up a network and starting
        an agent inside is work that containers skip.
      </p>
      <p>
        We promise a sandbox in about <strong>400 ms</strong> from the create call. This article explains where that number comes
        from, why most creates are much faster than that, and where the honest edge of the promise is.
      </p>
      <Code label="The call we are timing" lang="bash">{`
pt sandbox create -t pt-base
# or, holding the response until the box is up:
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \\
  -H "Authorization: Bearer $PT_TOKEN" -d '{"template": "pt-base"}'
`}</Code>

      <H2 id="warm">The warm path: claim, don’t boot</H2>
      <p>
        The fastest way to boot a VM is to have booted it already. Each host keeps a <strong>warm pool</strong>: VMs started from a
        template ahead of demand, idle, owned by an internal pool account that is excluded from listings and from billing. A create
        that can use one does not start a hypervisor at all. It runs a single database transaction that atomically re-owns a pooled VM
        for your organization, injects your environment, and returns.
      </p>
      <p>
        The pool refills itself in the background. Rather than cold-booting each replacement, a host builds a snapshot of a ready VM
        once per template and spawns new pool members with <code>restore_clone</code>, which restores that snapshot. On our hosts a
        restore-clone takes roughly 50 to 100 ms where a cold boot takes around a second, and clones of the same snapshot share their
        identical memory pages, so a full pool costs less RAM than the sum of its VMs.
      </p>
      <Fig caption="FIG. 1 — A create takes the warm path when the host’s pool has a VM for the template, and the cold path otherwise.">
        <PathDiagram />
      </Fig>

      <H2 id="cold">The cold path</H2>
      <p>
        When the pool for a template is empty, Platinum boots for real. The scheduler picks a host, and the host clones the template’s
        root filesystem with a copy-on-write reflink (no bytes copied), sets up a TAP interface, starts a Cloud Hypervisor process and
        waits for the in-VM agent to answer over vsock. Environment variables are written into the guest before it boots, so the first
        process sees them.
      </p>
      <p>
        Each step is small, but together they are what the 400 ms promise has to cover on a bad day: a template that is new to a host,
        a pool that was just drained by a burst, a create that lands during a refill.
      </p>

      <H2 id="stateful">Templates that start warm</H2>
      <p>
        A booted kernel is only half of “ready”. Your agent often needs a language server running, a dev server listening, a model
        loaded. For that, a template can be captured <strong>stateful</strong>: the build boots a VM, waits for your readiness
        condition, then snapshots the running VM, memory included, on every ready host. Every sandbox created from it resumes that
        image, with your processes already mid-flight.
      </p>
      <Call title="Fallback, never failure">If a memory restore fails on a host, the control plane retries the same create once as a cold boot. The sandbox comes up running without the warm memory, and a note in its metadata records that it fell back. It fails only if the cold boot fails too.</Call>

      <H2 id="measure">How we measure</H2>
      <p>
        We keep the terms strict, because “boot time” means five different things in five different blog posts:
      </p>
      <ul>
        <li><strong>Warm allocation</strong>: the create call claiming an already-running pool VM. No VM spawn, no kernel boot.</li>
        <li><strong>Cold boot</strong>: the pool was empty and we actually started a hypervisor process.</li>
        <li><strong>First-exec ready</strong>: wall time from the create call to the first command returning exit code 0. This is the number a user feels.</li>
      </ul>
      <p>
        On one test host, measured with the breakdown script in our repository, warm allocation took 14 ms at the median and 24 ms at
        p95; a cold boot took 98 ms at the median and 313 ms at p95; and first-exec ready after a warm allocation took 22 ms at the
        median. A command round trip over vsock took 4 ms. Those are host-side numbers; the 400 ms we quote is the end-to-end figure a
        user sees through the public API, with the network in the way.
      </p>
      <Code label="Reproduce on a host" lang="bash">{`
bash verify/perf-breakdown.sh
`}</Code>

      <H2 id="first">The first command</H2>
      <p>
        Booted is not the same as useful. The moment that matters is the first command returning, so the API is built to get you there
        without a polling loop. Pass <code>wait_for_state=running</code> on the create call and the server holds the response until
        the sandbox is up (or a timeout of up to 60 seconds passes). Then <code>exec</code> runs one process inside the VM over vsock
        and returns when it exits:
      </p>
      <Code label="Create, then run" lang="bash">{`
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'python3 -c "print(2+2)"'
`}</Code>
      <p>
        An argv array runs with <code>execve</code>, a string runs with <code>sh -c</code>, and the default timeout is 30 seconds (up to
        300). For anything that should outlive a request, such as a dev server, a build or a watcher, a managed process keeps running and
        streams its logs. For snippets, <code>run-code</code> takes a string of Python, Node or Bash and returns stdout, stderr and the
        exit code in one response.
      </p>

      <H2 id="after">After the first boot</H2>
      <p>
        A sandbox boots cold once. After that, the lifecycle is designed so it rarely has to again. <code>stop</code> saves memory where
        it can, so <code>start</code> resumes with processes intact. Sandboxes stop themselves after an idle period you set with
        <code> auto_stop_minutes</code>, archive themselves after <code>auto_archive_days</code> (the disk moves to cold storage and the
        local disk is freed), and come back with a plain <code>start</code>, which unarchives first when it has to.
      </p>
      <p>
        A request to a stopped sandbox’s preview URL, carrying a valid token, starts it and then forwards the request, so a sandbox that
        serves an app can sleep between visitors and wake on the next one. When your own system should decide when a sandbox runs, create
        it with <code>auto_resume: false</code> and only an explicit start brings it back.
      </p>

      <H2 id="limits">Where the cliff is</H2>
      <p>
        The warm path is a pool, and a pool can run dry. When a burst drains a host’s pool for a template, the remaining creates go
        through cold boot until the pool refills, and throughput falls with them: on the same test host it dropped from about 26
        sandboxes a second to about one a second once the pool was empty. That is the real shape of the system, and it is why pool
        sizing, refill speed and placement across hosts get as much engineering attention as the boot path itself.
      </p>
      <p>
        Two things soften the cliff. Templates can be pre-assembled on hosts when they are published (rolling out now), so the first creates on a host
        clone a ready root filesystem instead of fetching it. And because placement spreads a fleet across hosts, a burst of thousands
        of creates draws on many pools at once rather than draining one.
      </p>
      <p>
        The result is the experience the number is about: you ask for a computer, and before your next line of code runs, it is
        there, with its own kernel, ready for the first command.
      </p>
    </>
  );
}
