// Egress control and secrets. Sources: docs/networking.md (open default,
// block internet, allowOut/denyOut precedence, hostname matching, header
// rules and the per-sandbox CA, secrets × network table, blocked-connection
// signals, preview URLs and tokens), docs/cli.md (pt secret, bindings, the
// value never a flag), apps/api/src/orgSecrets/placeholder.ts (the opaque
// placeholder never enters guest env), docs/LIMITATIONS.md (the boundary).

import { Call, Code, Fig, H2, T, TB } from './prose';

function SecretPath() {
  return (
    <svg viewBox="0 0 680 190" role="img" aria-label="The sandbox sends a request without the credential; the proxy writes it for one exact host">
      <rect x={10} y={50} width={190} height={90} fill="#0b0b0d" stroke="#8b7bff" />
      <text x={22} y={74} {...TB}>sandbox</text>
      <text x={22} y={94} {...T}>GET api.example.com</text>
      <text x={22} y={112} {...T}>no credential inside</text>
      <rect x={260} y={50} width={170} height={90} fill="#0b0b0d" stroke="#34343b" />
      <text x={272} y={74} {...TB}>egress proxy · :443</text>
      <text x={272} y={94} {...T}>bound host? :443?</text>
      <text x={272} y={112} {...T}>write the header</text>
      <rect x={490} y={30} width={180} height={50} fill="#0b0b0d" stroke="#4dff9a" />
      <text x={502} y={52} {...TB}>api.example.com</text>
      <text x={502} y={68} {...T}>receives the credential</text>
      <rect x={490} y={110} width={180} height={50} fill="#0b0b0d" stroke="#34343b" />
      <text x={502} y={132} {...TB}>any other host</text>
      <text x={502} y={148} {...T}>never sees it</text>
      <g stroke="#55555c" fill="none"><path d="M200 95 H260" /><path d="M430 80 L490 55" /><path d="M430 110 L490 135" /></g>
    </svg>
  );
}

export default function EgressSecrets() {
  return (
    <>
      <H2 id="default">Open by default</H2>
      <p>
        A new Platinum sandbox can reach the internet. That is the right default for most agent work: installing packages, cloning
        repositories, calling APIs. It is also the first thing to narrow when an agent runs code you did not write, or holds anything you
        would not want copied somewhere else. This article covers the controls, from a single switch to an exact list of hosts, and how
        a credential can be used by a sandbox without ever being inside it.
      </p>
      <p>The bluntest control is a sandbox with no route out at all. The policy is applied to the interface before the VM boots:</p>
      <Code label="No internet" lang="bash">{`
pt sandbox network $SBX --no-internet
`}</Code>

      <H2 id="allow">Allow only some destinations</H2>
      <p>
        Between open and closed is an allowlist. <code>allowOut</code> takes IP addresses, CIDR blocks, hostnames and <code>*.</code>
        wildcards; <code>denyOut</code> takes addresses. A hostname allowlist always comes with the catch-all deny, so everything not
        listed is blocked:
      </p>
      <Code label="Allow three destinations, block the rest" lang="bash">{`
pt sandbox network $SBX --allow-out api.example.com,*.github.com,8.8.8.8 --deny-out all
`}</Code>
      <ul>
        <li>Platinum reads the hostname from the TLS server name on port 443 and the <code>Host</code> header on port 80. Other ports are filtered by address only.</li>
        <li>Platinum resolves an allowed hostname itself and connects to that result, so a sandbox cannot reach a different address by claiming an allowed name.</li>
        <li><code>*.github.com</code> matches any subdomain of <code>github.com</code>, not <code>github.com</code> itself.</li>
        <li>Precedence is explicit: address allows first, then address denies, then hostname rules, then the default.</li>
      </ul>
      <p>
        A blocked HTTP request gets a <code>403</code> with <code>X-Platinum-Egress: blocked</code>, and a blocked HTTPS connection
        closes before the TLS handshake. The policy survives stop and start, and you can replace it on a running sandbox at any time.
      </p>

      <H2 id="headers">Headers, and the per-sandbox CA</H2>
      <p>
        Sometimes a sandbox should not just reach a host, but reach it carrying something: a tenant header, a routing hint, a token. A
        network rule injects headers into requests to one host. Injecting into HTTPS is impossible without terminating TLS, so for a host
        with a rule Platinum does exactly that, with a <strong>certificate authority generated for that sandbox alone</strong>, trusted
        inside it, while verifying the real origin’s certificate on the way out. Every host without a rule passes through untouched.
      </p>
      <Code label="Add a header for one host" lang="bash">{`
pt sandbox network $SBX --header 'api.example.com:X-Tenant:acme'
`}</Code>
      <p>
        A header rule’s value is part of the sandbox’s policy and can be read back. That is fine for a tenant id. It is not fine for a
        credential, which is what secrets are for.
      </p>

      <H2 id="secrets">Secrets bound to one sandbox</H2>
      <p>
        A Platinum secret is an organization credential a sandbox can <strong>spend but never hold</strong>. You store the finished
        header value once; it is encrypted, and no command or endpoint ever returns it. You bind it to a sandbox and name the exact hosts
        it may be sent to. Nothing about it enters the sandbox: when the agent calls one of those hosts over HTTPS, the egress proxy
        writes the header on the way out. The agent makes a normal request and the credential arrives on the other side.
      </p>
      <Code label="Store, attach, inspect" lang="bash">{`
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
pt sandbox create -t pt-base --secret search-api
pt sandbox secrets $SBX        # armed / arming / unavailable
`}</Code>
      <Fig caption="FIG. 1 — The sandbox holds nothing. The proxy writes the credential only into HTTPS requests to the secret’s exact hosts.">
        <SecretPath />
      </Fig>
      <p>A few properties fall out of that design:</p>
      <ul>
        <li><strong>The value is never on a command line.</strong> <code>pt secret create</code> reads it from a hidden prompt or stdin, so it never reaches shell history, <code>ps</code> or a CI log.</li>
        <li><strong>It never lands on the guest’s disk.</strong> Nothing secret-related is written into the guest environment, so nothing can leak into a snapshot, a clone or a backup.</li>
        <li><strong>It is bound, not global.</strong> A binding lets exactly one sandbox spend the secret. Rotating a secret stores a new value without recreating any sandbox; unbinding revokes one sandbox’s use at once.</li>
        <li><strong>It works with your network policy.</strong> On an open sandbox every destination stays reachable and only the secret’s hosts receive the credential; on a restricted one, the secret’s exact hosts become reachable and everything else stays blocked.</li>
      </ul>
      <p>
        Because the proxy terminates TLS for the secret’s hosts with the sandbox’s own CA, the commands an agent runs trust it out of the
        box: <code>curl</code>, language runtimes and package managers inside the sandbox talk to the allowed host normally, and the
        credential arrives on the other side.
      </p>

      <H2 id="boundary">Where the boundary is</H2>
      <p>We would rather you know exactly what this does not do:</p>
      <ul>
        <li>Credential transforms support HTTP/1.1 over TCP port 443. QUIC, HTTP/3, HTTP/2, gRPC, ECH, mTLS and certificate pinning cannot receive a managed credential; unrelated traffic still uses whatever the network policy allows.</li>
        <li>Anything where the client computes over the secret (AWS SigV4, HMAC body signing, presigned URLs, OAuth client secrets in a form body, database connections, SSH) is outside the mechanism. A proxy that writes a header cannot sign a request it did not build.</li>
        <li>An allowlisted host that echoes requests back can publish the credential to the sandbox. Allow only hosts that consume it.</li>
        <li>Widening a secret’s allowed hosts is a disclosure, so it needs the <code>secrets:use</code> scope as well as <code>secrets:write</code>.</li>
      </ul>
      <Call title="Rule of thumb">If the service takes a bearer token or an API key in a header over HTTPS, bind it as a secret. If it needs a signature, keep the signing outside the sandbox and hand the agent the result.</Call>

      <H2 id="live">Changing a live policy</H2>
      <p>
        Policies are not fixed at create. <code>updateNetwork</code> replaces a running sandbox’s whole policy in one call (it does not
        merge, and an empty object clears every rule), and <code>GET /v1/sandboxes/:id/network</code> reads it back. A common pattern is
        to start an agent open while it installs dependencies, then lock it to the two or three hosts its task needs before handing it
        untrusted input.
      </p>
      <Code label="Tighten after setup" lang="bash">{`
pt sandbox network $SBX --allow-out api.example.com --deny-out all
pt sandbox network $SBX --show
`}</Code>
      <p>
        One destination is handled before any per-sandbox rule is evaluated: the link-local metadata range,
        <code> 169.254.0.0/16</code>, is guarded host-wide on the forward path and matched on destination only, so it cannot be reached by
        spoofing a source address. Keeping it in your own deny list as well is harmless and still good practice.
      </p>

      <H2 id="preview">The inbound side: preview URLs</H2>
      <p>
        Egress is half of networking. The other half is letting the world in on your terms. Exposing a port gives it a signed preview URL
        whose token lasts a day by default; re-exposing mints a fresh token, a single leaked token can be revoked without removing the
        exposure, and unexposing kills every token ever minted for the port. A request with a valid token to a stopped sandbox starts it
        and then forwards the request; a request without one never starts anything.
      </p>
      <Code label="Expose, open, revoke" lang="bash">{`
pt sandbox expose $SBX 8000
pt sandbox open $SBX 8000
pt sandbox revoke $SBX "<the t= value>" --reason "leaked in a screenshot"
`}</Code>
      <p>
        Put together: a sandbox that can reach only the hosts it needs, spends credentials it cannot read, and answers only callers you
        signed a URL for. Isolation, by design, in both directions.
      </p>
    </>
  );
}
