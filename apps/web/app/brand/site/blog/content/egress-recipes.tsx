// Egress recipes for agent fleets. Every claim maps to the egress fact sheet
// (A*, B*, C*) plus: docs/inference.md (base URL, `inference` key scope),
// docs/cli.md (pt secret …, pt sandbox exec), docs/audit.md and
// apps/api/src/api/sandboxes.ts / secrets.ts (sandbox.egress_policy,
// sandbox.network and secret.* audit events).

import { Call, Code, Fig, H2, T, TB } from './prose';

function Fence() {
  const hosts = ['api.platinum.dev  · model + bound key', 'registry.npmjs.org', 'pypi.org · files.pythonhosted.org', 'github.com · *.github.com'];
  return (
    <svg viewBox="0 0 700 230" role="img" aria-label="An agent sandbox whose only routes out are its model provider and its package registries; everything else is denied">
      <rect x={10} y={70} width={170} height={90} fill="#0b0b0d" stroke="#8b7bff" />
      <text x={22} y={96} {...TB}>agent sandbox</text>
      <text x={22} y={116} {...T}>untrusted input</text>
      <text x={22} y={134} {...T}>holds no keys</text>
      {hosts.map((h, i) => (
        <g key={h} transform={`translate(330 ${10 + i * 44})`}>
          <rect width={300} height={34} fill="#0b0b0d" stroke={i === 0 ? '#4dff9a' : '#34343b'} />
          <text x={12} y={22} {...(i === 0 ? TB : T)}>{h}</text>
        </g>
      ))}
      <rect x={330} y={190} width={300} height={34} fill="#0b0b0d" stroke="#ff5b35" strokeDasharray="4 3" />
      <text x={342} y={212} {...T}>everything else · 0.0.0.0/0 denied</text>
      <g stroke="#55555c" fill="none">
        {[27, 71, 115, 159, 207].map((y) => <path key={y} d={`M180 115 L330 ${y}`} />)}
      </g>
    </svg>
  );
}

export default function EgressRecipes() {
  return (
    <>
      <H2 id="shape">The shape of a well-fenced agent</H2>
      <p>
        The previous two articles describe the machinery: an address chain on every packet, a proxy that reads names in the clear, a
        per-sandbox CA used only where a credential goes, and secrets the guest never holds. This one is about using it. The goal for most
        agent fleets is the same shape: an agent can reach its model and its package registries, uses a key it cannot read, and reaches
        nothing else — while you can see, after the fact, who changed any of that.
      </p>
      <Fig caption="FIG. 1 — The target: a short list of exact routes out, one of them carrying a credential the sandbox cannot read, and a default deny for the rest.">
        <Fence />
      </Fig>

      <H2 id="model-key">Recipe 1 · The model key as a bound secret</H2>
      <p>
        An agent calling a model needs an API key, and an API key in an environment variable is one <code>env</code> away from a prompt
        injection’s exfiltration. Store it as a secret instead. Here the model is Platinum Inference, whose keys carry the
        <code> inference</code> scope:
      </p>
      <Code label="Once, outside the sandbox" lang="bash">{`
pt key create --name agent-inference --scope inference      # prints the key once
printf 'Bearer %s' "$INFERENCE_KEY" | \\
  pt secret create inference --allow api.platinum.dev --header authorization
`}</Code>
      <p>
        Inside the sandbox, the agent uses any OpenAI client with the Platinum base URL. It still has to pass some string as the API key —
        any placeholder will do, because the proxy sets the <code>Authorization</code> header on the way out and overwrites whatever the
        client sent:
      </p>
      <Code label="Inside the sandbox" lang="python">{`
from openai import OpenAI

client = OpenAI(base_url="https://api.platinum.dev/v1/inference", api_key="unused")
reply = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "Summarise the failing test."}],
)
`}</Code>
      <Call title="Why this works for any provider">
        The same pattern fits any service that takes a bearer token or key in a header over HTTPS. It does not fit services that need a
        signature computed over the request; keep those outside the sandbox.
      </Call>

      <H2 id="lockdown">Recipe 2 · Install open, then lock down</H2>
      <p>
        Dependency installs want the open internet; untrusted input wants a fence. Do them in that order. Create the sandbox with the
        secret attached — its egress is applied before the VM boots — install, then narrow the policy before the agent sees anything you
        did not write:
      </p>
      <Code label="Create, install, fence" lang="bash">{`
SBX=$(pt sandbox create -t pt-base --secret inference -q)
pt sandbox exec $SBX 'npm ci && pip install -r requirements.txt'

pt sandbox network $SBX \\
  --allow-out api.platinum.dev,registry.npmjs.org,pypi.org,files.pythonhosted.org,github.com,*.github.com \\
  --deny-out all
pt sandbox network $SBX --show
`}</Code>
      <ul>
        <li><code>*.github.com</code> does not match <code>github.com</code>, so list both when you need both.</li>
        <li>The secret’s host stays reachable on a restricted sandbox even if you forget to list it, and only that exact host receives the credential. Listing it anyway keeps the policy readable.</li>
        <li>A narrowing takes effect on connections that are already open, not only new ones: address rules apply to every packet, and every policy change closes the proxied connections decided under the old one.</li>
        <li>Keep <code>169.254.169.254/32</code> in a deny list on sandboxes that run code you did not write.</li>
      </ul>

      <H2 id="fleet">Recipe 3 · A fleet with one declared set of credentials</H2>
      <p>
        For a fleet, think of credentials as configuration that converges rather than as calls you sequence. Each sandbox exposes its
        credential set as one resource: <code>PUT /v1/sandboxes/:id/secrets</code> makes the set be exactly what you send, computing the
        bind/unbind diff in one transaction with one epoch bump, so re-sending the same set is a genuine no-op instead of a re-mint that
        sends every host back to the lease endpoint. <code>DELETE /v1/sandboxes/:id/secrets/:alias</code> drops one by the name you gave
        it.
      </p>
      <p>
        At create time the CLI covers the same ground: <code>--secret</code> is repeatable, and every sandbox you fork for a run can be
        given the same set. Rotation then happens once, at the secret, and reaches every bound sandbox without recreating any:
      </p>
      <Code label="Rotate a key across a whole fleet" lang="bash">{`
printf 'Bearer %s' "$NEW_INFERENCE_KEY" | pt secret rotate $SECRET_ID
`}</Code>
      <p>
        A sandbox never needs, and never gets, the ability to manage its own credentials: the key that lives inside a sandbox lacks the
        <code> secrets:use</code> scope that every mutating secrets route checks, so it can read its descriptors but cannot arm anything.
      </p>

      <H2 id="offline">Recipe 4 · An evaluation fleet with no route out</H2>
      <p>
        Some workloads should not touch the network at all: scoring a model’s patches against a test suite, replaying a recorded task,
        grading. Bake what they need into a template or a snapshot, then create the fleet with internet access off <em>in the create
        call</em>. That policy is applied to the sandbox’s interface before the VM boots, so there is no window in which it has a route
        out:
      </p>
      <Code label="Closed from the first instruction" lang="bash">{`
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \\
  -H "Authorization: Bearer $PT_TOKEN" \\
  -d '{"template": "eval-suite", "allow_internet_access": false}'
`}</Code>
      <p>
        The SDKs take the same flag (<code>allowInternetAccess: false</code>, <code>allow_internet_access=False</code>). The CLI’s
        <code> pt sandbox network $SBX --no-internet</code> sets the same policy on a sandbox that already exists, which is right for
        locking one down but leaves the moments after create open.
      </p>
      <p>
        Internet access off is the same policy as denying <code>0.0.0.0/0</code>, and because a restricted policy also refuses IPv6,
        a dual-stack test harness cannot find a second way out. The sandbox can still reach its own ports on <code>127.0.0.1</code>, which
        is all most test suites need. If a grader must report results, give it one exact host and nothing else rather than opening the
        fleet.
      </p>

      <H2 id="tenant">Recipe 5 · A header per tenant, without a secret</H2>
      <p>
        Not every header is a credential. A multi-tenant agent platform often wants every call to its own backend to carry the tenant it
        is acting for. A network rule does that, and it is readable back by design, which is exactly right for an identifier and exactly
        wrong for a key:
      </p>
      <Code label="Tag every call to one host" lang="bash">{`
pt sandbox network $SBX --header 'api.example.com:X-Tenant:acme'
`}</Code>
      <p>
        Rules are set, never appended, so the agent cannot add a second conflicting value; headers that control message framing —
        <code> Host</code>, <code>Content-Length</code>, <code>Transfer-Encoding</code>, <code>Connection</code> and the like — are refused
        outright. A rule grants no access on its own: on a restricted sandbox, list the host in the allow-list as well. And because writing a
        header into HTTPS means terminating TLS for that host, this is one of the two cases where the sandbox’s own CA comes into play; every
        other host is still spliced through untouched.
      </p>

      <H2 id="observe">Recipe 6 · Seeing what a sandbox can do, and what changed</H2>
      <p>Three questions come up in every incident review, and each has a direct answer:</p>
      <Code label="What may it reach, and with what?" lang="bash">{`
pt sandbox network $SBX --show       # the policy as stored, read back
pt sandbox secrets $SBX              # each credential: armed · arming · unavailable
pt secret get $SECRET_ID             # one secret and its live bindings (never the value)
`}</Code>
      <ul>
        <li><strong>Who changed it?</strong> The organization audit log records policy changes on a sandbox (<code>sandbox.egress_policy</code> for the CIDR API, <code>sandbox.network</code> for the network API) and every secret create, update, rotate, bind and unbind.</li>
        <li><strong>What did it try?</strong> Inside the sandbox, a blocked HTTP request comes back as <code>403</code> with <code>X-Platinum-Egress: blocked</code>, a blocked HTTPS connection closes before the handshake, and a credential that is not armed yet fails closed with <code>503</code>. Make your agent log those three answers; they are the fastest way to tell policy from outage.</li>
        <li><strong>What did it send?</strong> Platinum does not record the contents of traffic inside a sandbox, and the audit log does not record network traffic. If you need request logs, have the agent write them, or route through a service you operate.</li>
      </ul>

      <H2 id="inbound">Recipe 7 · The way back in</H2>
      <p>
        A fenced agent often serves something: a preview of the app it is building, a report. Expose the port and share a signed URL. A
        private exposure needs its token, which lasts a day by default; re-exposing mints a fresh one, one leaked token can be revoked
        without touching the others, and unexposing kills every token ever minted for that port. A request without a valid token never
        wakes a stopped sandbox.
      </p>
      <Code label="Share a preview, revoke one leak" lang="bash">{`
pt sandbox expose $SBX 3000
pt sandbox revoke $SBX "<the t= value>" --reason "pasted in a public channel"
`}</Code>

      <H2 id="limits">Limits to plan around</H2>
      <ul>
        <li>Hostnames are read on ports 80 and 443 only; other ports are filtered by address.</li>
        <li>Credential rewriting is HTTP/1.1 over TCP 443. HTTP/2, gRPC, QUIC, mTLS and pinned clients still pass where the policy allows, but cannot carry a bound credential.</li>
        <li>A secret’s allowed hosts are exact names, no wildcards, and widening them needs the <code>secrets:use</code> scope: treat it like sharing the key.</li>
        <li>Restricting egress limits where authenticated data can go. It does not stop an agent from using an API it is allowed to call.</li>
        <li>Address rules are only as strong as the source address. The host’s anti-spoofing makes that address trustworthy while it is armed, and bound credentials are withdrawn whenever it is not.</li>
      </ul>
      <Call title="The checklist">
        Keys as bound secrets. Install, then fence. Exact hosts, default deny, metadata denied. Check <code>--show</code> and
        <code> secrets</code>, and read the audit log when something changes.
      </Call>
    </>
  );
}
