// How traffic leaves a sandbox. Every claim maps to the egress fact sheet
// (A1–A22): hosts/host-agent/cmd/host-agent/egress.go, egressproxy.go,
// egressproxy_linux.go, l2iso.go; internal/egresspolicy (policy.go, sni.go,
// httphost.go, safeaddr.go); infra/03-network.sh; apps/api/src/api/network.ts;
// docs/networking.md.

import { Call, Code, Fig, H2, T, TB } from './prose';

function Path() {
  return (
    <svg viewBox="0 0 700 260" role="img" aria-label="A packet leaves the sandbox through the bridge, the per-sandbox nftables chain, and only when needed the egress proxy">
      <rect x={10} y={95} width={130} height={70} fill="#0b0b0d" stroke="#8b7bff" />
      <text x={22} y={120} {...TB}>sandbox</text>
      <text x={22} y={138} {...T}>tap · own IP</text>
      <text x={22} y={154} {...T}>own kernel</text>
      <rect x={175} y={95} width={130} height={70} fill="#0b0b0d" stroke="#34343b" />
      <text x={187} y={120} {...TB}>bridge</text>
      <text x={187} y={138} {...T}>anti-spoof</text>
      <text x={187} y={154} {...T}>guest↛guest</text>
      <rect x={340} y={95} width={150} height={70} fill="#0b0b0d" stroke="#34343b" />
      <text x={352} y={120} {...TB}>nft · sandbox chain</text>
      <text x={352} y={138} {...T}>addresses, ports</text>
      <text x={352} y={154} {...T}>every packet</text>
      <rect x={340} y={10} width={150} height={60} fill="#0b0b0d" stroke="#8b7bff" strokeDasharray="4 3" />
      <text x={352} y={34} {...TB}>egress proxy</text>
      <text x={352} y={52} {...T}>:80 / :443, names</text>
      <rect x={530} y={95} width={160} height={70} fill="#0b0b0d" stroke="#34343b" />
      <text x={542} y={120} {...TB}>internet</text>
      <text x={542} y={138} {...T}>origin, verified</text>
      <rect x={340} y={200} width={150} height={50} fill="#0b0b0d" stroke="#34343b" />
      <text x={352} y={222} {...TB}>metadata guard</text>
      <text x={352} y={238} {...T}>169.254/16 · dst only</text>
      <g stroke="#55555c" fill="none">
        <path d="M140 130 H175" /><path d="M305 130 H340" /><path d="M490 130 H530" />
        <path d="M415 95 V70" /><path d="M490 40 H610 V95" />
        <path d="M415 165 V200" />
      </g>
      <text x={500} y={30} {...T}>only if names or rules</text>
    </svg>
  );
}

function Order() {
  const rows: [string, string, string][] = [
    ['1', 'drop', 'the sandbox subnet — cross-tenant, never overridable'],
    ['2', 'accept', 'DNS resolvers on :53 — only when names are filtered'],
    ['3', 'accept', 'every address you allowed'],
    ['4', 'drop', 'every address you denied (0.0.0.0/0 = default deny)'],
    ['5', 'accept', 'everything else — no policy means open'],
  ];
  return (
    <svg viewBox="0 0 700 200" role="img" aria-label="The five rule groups of a sandbox chain, evaluated top to bottom">
      {rows.map(([n, v, d], i) => (
        <g key={n} transform={`translate(10 ${10 + i * 37})`}>
          <rect width={680} height={30} fill="#0b0b0d" stroke="#34343b" />
          <text x={14} y={20} {...T}>{n}</text>
          <text x={46} y={20} {...TB} fill={v === 'drop' ? '#ff5b35' : '#4dff9a'}>{v}</text>
          <text x={120} y={20} {...T}>{d}</text>
        </g>
      ))}
    </svg>
  );
}

export default function EgressArchitecture() {
  return (
    <>
      <H2 id="path">Three layers between a sandbox and the internet</H2>
      <p>
        An agent in a Platinum sandbox opens a connection the way any program does: it resolves a name, opens a socket and writes bytes.
        Between that socket and the internet sit three layers, and which of them a given connection meets depends on what you asked the
        sandbox to be allowed to do. Understanding the layers is the fastest way to predict what an egress policy will and will not do.
      </p>
      <Fig caption="FIG. 1 — The bridge isolates sandboxes from each other; the sandbox’s own chain filters addresses on every packet; the proxy joins only when a policy names hosts or rewrites requests.">
        <Path />
      </Fig>
      <ol>
        <li><strong>The bridge.</strong> Every sandbox has its own TAP device and its own address. On the bridge, frames from one sandbox to another are dropped outright, and frames whose source address is not the one that TAP was allocated are dropped too.</li>
        <li><strong>The sandbox’s chain.</strong> An nftables chain named after the sandbox’s TAP filters what leaves it, by address and port. This is the only layer most sandboxes ever need.</li>
        <li><strong>The egress proxy.</strong> A host-side proxy that reads hostnames and, for hosts with a rule, rewrites requests. It is in the path only for sandboxes whose policy needs it.</li>
      </ol>

      <H2 id="chain">The sandbox’s own chain</H2>
      <p>
        When you set a policy, the control plane validates it, normalizes it into one canonical shape and sends it to the host that runs
        the sandbox. The host validates it again — every address it is given ends up in a root-owned <code>nft</code> command, and a
        validator that exists only on the far side of an RPC is one bug away from being no validator at all — and compiles it into a chain.
        nftables is first-match-wins, so the semantics are simply the order the rules are written in:
      </p>
      <Fig caption="FIG. 2 — A sandbox chain, top to bottom. Allows are written before denies, which is how an explicit allow wins.">
        <Order />
      </Fig>
      <p>
        That ordering is the whole precedence model you see in the API: explicit address allows win, explicit address denies beat hostname
        rules, and a hostname rule beats only the catch-all default deny. A policy with restrictions of any kind also refuses IPv6 outright
        with an administrative-prohibited reject, so a dual-stack client cannot route around an IPv4 list. An open policy restricts
        nothing, so IPv6 stays open with it.
      </p>
      <Code label="The three ways to express the same ‘closed’" lang="bash">{`
pt sandbox network $SBX --no-internet                     # allow_internet_access: false
pt sandbox network $SBX --deny-out 0.0.0.0/0              # the literal default-deny marker
pt sandbox egress  $SBX --mode deny                        # the original CIDR API, empty list
`}</Code>
      <p>
        The chain is hooked into the host’s forward path by the sandbox’s source address and <strong>inserted at the top</strong>, ahead of
        the generic rule that accepts established traffic. That detail matters later: it means the sandbox’s rules are consulted for every
        packet it sends, not only for the first packet of a new connection.
      </p>

      <H2 id="proxy">The proxy, and when it is in the path</H2>
      <p>
        Addresses are not enough for most real allow-lists. “Let this agent reach <code>pypi.org</code>” is a statement about a name, and
        names map to addresses that change. For that, and for request rewriting, a policy turns on the egress proxy. Ports 80 and 443 of
        that sandbox are redirected to a listener on the host; the address the guest actually dialed survives in the kernel’s connection
        tracking and is read back from there, so the proxy never has to take the guest’s word for where it was going.
      </p>
      <p>
        A pure address policy — the common case — never involves the proxy at all: no redirect, no termination, no added latency. The proxy
        exists only for sandboxes whose policy names hosts or carries a rule.
      </p>
      <ul>
        <li><strong>On port 443</strong> the hostname comes from the TLS ClientHello’s server name, which is plaintext. The proxy parses it with a small bounds-checked parser of its own, decides, and then <em>splices the connection through byte for byte</em>. It holds no keys and sees no content.</li>
        <li><strong>On port 80</strong> the hostname comes from the request. If a request carries a second host in an absolute URL and the two disagree, or the authority contains user information, there is no single answer, and the request is refused.</li>
        <li><strong>On other ports</strong> there is no hostname to read, so traffic is filtered by address only.</li>
      </ul>
      <Call title="What the platform can see">
        Filtering by name means Platinum can see which host a sandbox called. It does not mean Platinum can see what was sent: TLS is
        terminated only for hosts that carry a rewrite rule, and only that sandbox’s rules. Everything else is spliced unread.
      </Call>

      <H2 id="resolve">Resolve, check, dial</H2>
      <p>
        The proxy is a confused deputy by construction: its upstream connections come from the host, so none of the forward-path rules
        apply to them. Left alone, a tenant could allow-list a name that resolves to a cloud metadata address or to the host’s own
        loopback, and have the host fetch it on their behalf. So the proxy resolves allowed names itself and refuses, whatever the policy
        says, destinations a sandbox could not reach on its own: link-local and metadata ranges, loopback and other addresses that are
        meaningless as a destination.
      </p>
      <p>
        It checks twice — once on the resolved address, and again inside the dialer on the exact socket address the kernel is about to
        connect to — which closes the DNS-rebinding window between resolving a name and using it. Ordinary private ranges are deliberately
        allowed through, for parity: a sandbox already reaches them by address, and an allow-listed internal hostname should behave the
        same as the same address written as a CIDR.
      </p>
      <p>
        When names are filtered, the sandbox still needs to look them up, so the chain carries one carve-out: DNS on port 53 to the
        resolvers Platinum uses (<code>1.1.1.1</code> and <code>8.8.8.8</code>). It is scoped to port 53 rather than the whole address so it
        cannot double as a DNS-over-HTTPS tunnel to somewhere else.
      </p>

      <H2 id="allow">Writing an allow-list</H2>
      <Code label="Names, wildcards and addresses, with the default deny" lang="bash">{`
pt sandbox network $SBX \\
  --allow-out api.example.com,*.github.com,8.8.8.8 \\
  --deny-out all
pt sandbox network $SBX --show
`}</Code>
      <ul>
        <li>A hostname allow-list requires the default deny. The API refuses one without it, because a list of names on an otherwise open sandbox restricts nothing while looking like it does.</li>
        <li><code>*.github.com</code> matches every subdomain of <code>github.com</code>, not <code>github.com</code> itself.</li>
        <li>Deny lists take addresses only. A name in a deny list is rejected rather than silently ignored.</li>
        <li>A rewrite rule grants no access by itself. On a restricted sandbox, list the host in the allow-list too.</li>
      </ul>

      <H2 id="live">Changing a policy on a running sandbox</H2>
      <p>
        A policy update replaces the whole policy in one call — it does not merge, and an empty policy clears every rule. It survives stop
        and start, and the dashboard’s network panel applies changes immediately. Two mechanisms make a narrowing take effect on traffic that
        is already flowing:
      </p>
      <ul>
        <li><strong>Addresses:</strong> because the sandbox’s chain sits above the generic established-traffic accept, a newly denied address stops getting the sandbox’s outbound packets at once, including those of connections opened before the change.</li>
        <li><strong>Names and rules:</strong> every policy generation closes every proxied connection decided under the previous one — spliced connections, which cannot be re-decided mid-stream, and parsed keep-alive connections alike. A newly removed host is not reachable through a socket opened a minute earlier.</li>
      </ul>
      <Code label="Start open, then lock down before untrusted input" lang="bash">{`
pt sandbox exec $SBX 'npm ci'
pt sandbox network $SBX --allow-out api.example.com --deny-out all
`}</Code>

      <H2 id="isolation">What sits underneath: isolation and spoofing</H2>
      <p>
        Egress filtering is per sandbox; isolation between sandboxes is a separate, lower layer. On the bridge, frames from one sandbox to
        another are dropped, and routed guest-to-guest traffic is dropped as well. Those drops are installed when the host starts, verified
        on a timer, and fail closed.
      </p>
      <p>
        The sandbox’s chain identifies its traffic by source address, so it is only as trustworthy as that address. An anti-spoofing layer
        on the bridge drops any frame whose IP, ARP, MAC or IPv6 source is not the one its TAP was allocated. We would rather state its one
        caveat than have you find it: anti-spoofing arms only when every port on the bridge is accounted for, and disarms itself — loudly,
        every cycle — rather than risk blackholing a sandbox if one is not. While it is disarmed, a malicious guest could forge a source
        address and dodge its own address rules. Cross-tenant drops stay up either way, and as the next article explains, credentials do
        not: a host without armed anti-spoofing withdraws every bound secret.
      </p>
      <p>
        Cloud metadata addresses get their own host-wide guard: a second base chain on the forward path, evaluated before any sandbox’s
        chain and matched on destination only, which a guest cannot spoof. Operators choose whether it counts or drops (the shipped default
        counts), so keep <code>169.254.169.254/32</code> in your own deny list on any sandbox that runs code you did not write.
      </p>

      <H2 id="blocked">What a blocked connection looks like</H2>
      <ul>
        <li>A blocked HTTP request gets <code>403</code> with the header <code>X-Platinum-Egress: blocked</code>.</li>
        <li>A blocked HTTPS connection is closed before the TLS handshake.</li>
        <li>A TCP connect to a blocked name can look like it succeeded: the proxy has to accept the connection before it can read the hostname. Check for an application-level response, not for a successful <code>connect()</code>.</li>
      </ul>
      <Call title="In one line">
        Addresses are filtered in the kernel on every packet; names are read in the clear and spliced through; requests are only ever opened
        for hosts you asked Platinum to rewrite.
      </Call>
    </>
  );
}
