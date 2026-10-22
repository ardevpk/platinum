// The per-sandbox CA and bound secrets. Every claim maps to the egress fact
// sheet (B1–B17): hosts/host-agent/cmd/host-agent/egressca.go, egressproxy.go,
// egresssecrets.go, secretlease.go, secretmem_linux.go;
// apps/api/src/api/secrets.ts, sandboxSecrets.ts, hosts.ts (lease TTL);
// apps/api/src/orgSecrets/placeholder.ts, lease.ts; commit b93919ba7 (#1640);
// docs/networking.md, docs/cli.md.

import { Call, Code, Fig, H2, T, TB } from './prose';

function Swap() {
  return (
    <svg viewBox="0 0 700 230" role="img" aria-label="The guest sends a plain request; the host proxy matches the destination, sets the header from a placeholder, swaps in the credential from an mlocked arena, and connects to the verified origin">
      <rect x={10} y={80} width={150} height={80} fill="#0b0b0d" stroke="#8b7bff" />
      <text x={22} y={104} {...TB}>guest</text>
      <text x={22} y={122} {...T}>POST api.example.com</text>
      <text x={22} y={140} {...T}>no key, no token</text>
      <rect x={210} y={60} width={250} height={120} fill="#0b0b0d" stroke="#34343b" />
      <text x={222} y={84} {...TB}>host · egress proxy</text>
      <text x={222} y={104} {...T}>1 SNI = bound host? terminate</text>
      <text x={222} y={122} {...T}>  with the sandbox’s own CA</text>
      <text x={222} y={140} {...T}>2 set header ← placeholder</text>
      <text x={222} y={158} {...T}>3 placeholder → value (arena)</text>
      <rect x={210} y={195} width={250} height={28} fill="#0b0b0d" stroke="#34343b" />
      <text x={222} y={213} {...T}>lease · mlocked · 15 s reconcile</text>
      <rect x={510} y={80} width={180} height={80} fill="#0b0b0d" stroke="#4dff9a" />
      <text x={522} y={104} {...TB}>api.example.com</text>
      <text x={522} y={122} {...T}>verified TLS</text>
      <text x={522} y={140} {...T}>Authorization: Bearer …</text>
      <g stroke="#55555c" fill="none"><path d="M160 120 H210" /><path d="M460 120 H510" /><path d="M335 180 V195" /></g>
    </svg>
  );
}

export default function EgressCaSecrets() {
  return (
    <>
      <H2 id="why">Why a sandbox needs its own certificate authority</H2>
      <p>
        Most egress control never looks inside a connection. Filtering by name reads the server name from the plaintext TLS hello and
        splices the bytes through untouched. But some things you want are only possible from inside the TLS session: adding a tenant
        header to every call to one API, or writing a credential into a request the agent sends without the agent ever holding it. A
        header is not visible, let alone writable, from outside an encrypted stream. The only construction that works is for the host to
        terminate TLS for that destination, which means the guest has to trust a certificate the host mints.
      </p>
      <p>
        Platinum makes that trust as small as it can be. <strong>Each sandbox gets its own certificate authority</strong>, and only when its
        policy actually carries a rewrite rule. Its private key is written to that sandbox’s host-side directory, readable by root only,
        never sent to the guest — only the certificate crosses — and it is deleted with the sandbox. An authority a guest is asked to trust
        can sign for that guest’s connections and nothing else. And terminating the guest’s TLS never means skipping the origin’s: the
        outbound leg is an ordinary, fully verified TLS connection against the host’s system roots.
      </p>

      <H2 id="trust">How the commands inside trust it</H2>
      <p>
        Trusting a CA inside a Linux guest is less uniform than it sounds. Node reads one variable, Python’s <code>requests</code> another,
        curl and OpenSSL their own, and some images ship an OpenSSL that only looks in a hashed directory. Platinum installs the
        sandbox’s certificate at <code>/etc/pt-egress-ca.crt</code>, writes a combined bundle — the image’s ordinary public roots plus the
        sandbox’s authority — at <code>/etc/pt-egress-ca-bundle.crt</code>, and points four variables at them:
      </p>
      <Code label="Inside a sandbox with a rewrite rule" lang="bash">{`
NODE_EXTRA_CA_CERTS=/etc/pt-egress-ca.crt
REQUESTS_CA_BUNDLE=/etc/pt-egress-ca-bundle.crt
SSL_CERT_FILE=/etc/pt-egress-ca-bundle.crt
CURL_CA_BUNDLE=/etc/pt-egress-ca-bundle.crt
`}</Code>
      <p>
        The bundle has to be the combined file. Pointing Python or curl at the Platinum authority alone would break every TLS connection the
        proxy deliberately leaves alone. The authority is valid for a year and the leaf certificates it mints for three months.
      </p>
      <p>
        A recent fix shows why the details matter. Binding a secret to a sandbox that was already running used to leave two gaps: the
        runtime install did not stage the certificate for <code>update-ca-certificates</code>, so images whose OpenSSL has a hashed
        directory but no default bundle file rejected the proxy, and the trust variables were written after the in-VM agent had read its
        environment, so commands it started never saw them. Now the host stages the certificate, creates the OpenSSL hash link where no tool
        exists, and keeps the bundle at a stable path; and the agent hands every child process the four variables as they are at that
        moment, dropping one the host revoked and keeping an image’s own. A secret bound to a running sandbox is trusted by the commands it
        runs.
      </p>

      <H2 id="per-destination">Terminate only where a credential goes</H2>
      <p>
        Which connections does the proxy open? The answer used to be “every HTTPS connection of a sandbox that holds a credential”, on
        sound-looking reasoning: a credential written to one host can be read back from wherever that host serves it, and a response
        scrubber cannot see through a splice. The price was steep. Binding one credential downgraded HTTPS to <em>every</em> host: pinned
        clients broke, HTTP/2, gRPC, mTLS and WebSocket upgrades became impossible, resumable downloads broke. That collateral was the best
        possible argument for unbinding the secret and pasting the raw key into an environment variable — strictly worse than what it
        bought.
      </p>
      <p>
        So termination is decided <strong>per destination</strong>. A connection is opened only when that server name’s rule carries a
        credential (or an armed binding names it). A sandbox holding a credential for one payment API splices its traffic to a code host
        exactly as an unbound sandbox does: no interception, HTTP/2, pinning and WebSocket intact.
      </p>

      <H2 id="secrets">Secrets: spend, never hold</H2>
      <p>
        A Platinum secret is an organization credential that a sandbox can use but never read. You store the finished header value once,
        name the <strong>exact</strong> hostnames it may be sent to (no wildcards) and the headers it may be written into, and bind it to
        sandboxes:
      </p>
      <Code label="Store, attach, check" lang="bash">{`
printf 'Bearer %s' "$SEARCH_API_KEY" | \\
  pt secret create search-api --allow api.example.com --header authorization
pt sandbox create -t pt-base --secret search-api
pt sandbox secrets $SBX        # armed · arming · unavailable
`}</Code>
      <p>
        The value is read from stdin or a hidden prompt, so it never reaches shell history or a process list, and no endpoint ever returns
        it — not on create, not to an administrator. The sandbox receives nothing: no environment variable, no file, not even the opaque
        token that stands for the credential. That token — <code>pt_secret_</code> followed by 26 random characters, 130 bits — lives only
        in the host-side policy as a rule’s header value. When the agent calls the bound host, the proxy sets that header itself and swaps
        the token for the credential on the way out, in one pass that never rescans its own output. There is no body or query substitution,
        so the guest has no way to relocate the credential somewhere it can read back.
      </p>
      <Fig caption="FIG. 1 — The guest sends a plain request. The host matches the destination, writes the header and swaps in the credential at the last moment.">
        <Swap />
      </Fig>

      <H2 id="lease">Leases: a host holds a credential only briefly</H2>
      <p>
        The control plane never pushes a credential to a host it did not ask for, and never hands one out for long. Every 15 seconds each
        host asks for leases on the sandboxes it is actually running. Each answer is per sandbox — a sealed bundle, “unchanged”, or one
        uniform denial that reveals nothing about why — and a lease lasts five minutes by default. The host opens bundles into memory that
        is locked out of swap, excluded from core dumps and from forked children, and opted out of memory deduplication, so a neighbouring
        guest cannot probe it through a deduplication side channel.
      </p>
      <p>A credential is usable only while all six of these hold, checked every time:</p>
      <ol>
        <li>an armed lease with enough time left;</li>
        <li>a proxy registry entry for the sandbox;</li>
        <li>the proxy listener actually bound;</li>
        <li>the armed epoch matching the last epoch the control plane asserted;</li>
        <li>the sandbox’s CA present when the policy needs one;</li>
        <li>anti-spoofing installed and enforcing on the host.</li>
      </ol>
      <p>
        The last condition looks like it belongs to another subsystem and does not. The proxy identifies a sandbox by its source address.
        If anti-spoofing were off, a guest that forged a neighbour’s address and MAC would have the neighbour’s credential written onto its
        own request. So when anti-spoofing goes away, the credentials go with it.
      </p>

      <H2 id="rotate">Rotation and revocation</H2>
      <p>
        Every change that could revoke a credential — bind, unbind, rotate, delete — bumps a per-sandbox epoch in the same transaction. A
        host holding an older epoch stops using it, and a revocation leaves the datapath within one 15-second reconcile plus one round trip.
        Rotation stores a new value without touching bindings, so no sandbox is recreated:
      </p>
      <Code label="Rotate, revoke one sandbox, delete" lang="bash">{`
pt secret rotate $SECRET_ID          # new value (stdin), same bindings
pt secret unbind $BINDING_ID         # one sandbox loses it
pt secret rm $SECRET_ID              # every binding revoked, value erased
`}</Code>
      <p>
        Editing where a secret may be sent is treated as what it is: a disclosure. Widening the allow-list to a server you control and then
        calling it from a bound sandbox would hand you the value, so changing the hosts, headers or echo behaviour requires the
        <code> secrets:use</code> scope on top of <code>secrets:write</code>, and the stored value is re-sealed to the new routing in the same
        transaction. A key that lives inside a sandbox can never arm itself.
      </p>

      <H2 id="echo">When a host echoes it back</H2>
      <p>
        A debug endpoint that reflects request headers, or an error page that quotes the authorization it rejected, would show the
        credential to the agent. Each secret sets what happens then: <code>--on-echo redact</code> replaces it in the response with a
        constant-length marker, <code>[pt-secret-redacted]</code>; <code>--on-echo block</code> ends the response. This is a tripwire for
        accidents, not a boundary. An origin that cooperates with the guest — or stores headers and serves them elsewhere — defeats any
        scrubber. Bind credentials only to hosts that consume them.
      </p>

      <H2 id="limits">Failure modes and limits</H2>
      <ul>
        <li><strong>Protocols.</strong> Credential rewriting works for HTTP/1.1 over TCP port 443. It does not reach QUIC, HTTP/3, HTTP/2, gRPC, ECH, mTLS or pinned clients. A rule carrying a secret on port 80 is refused with <code>426</code> rather than sent in the clear.</li>
        <li><strong>Signatures.</strong> Anything that computes over the secret — request signing, HMAC bodies, presigned URLs, database or SSH logins — cannot be done by a proxy that only writes a header. Sign outside the sandbox and hand the agent the result.</li>
        <li><strong>Use, not theft.</strong> A bound sandbox can still <em>use</em> the credential against its allowed hosts. Restricted network access limits where authenticated data can go; it does not stop the sandbox using the API.</li>
        <li><strong>Not armed yet.</strong> While a condition above does not hold, <code>pt sandbox secrets</code> says <code>arming</code> or <code>unavailable</code>, and a request that would carry the credential fails closed: the proxy answers <code>503</code> (“egress to … is temporarily unavailable for this sandbox”) instead of sending it without the credential. It recovers on its own once the lease arms.</li>
      </ul>
      <Call title="Rule of thumb">
        Bearer tokens and API keys in a header over HTTPS: bind them. Anything that needs a signature: keep it outside the box.
      </Call>
    </>
  );
}
