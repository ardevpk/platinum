# DaytoNah Networking Design

> Deep research for a production sandbox cloud built on Scaleway Elastic Metal with Firecracker microVMs.
> Author: research agent. Date: May 2026. Audience: founding engineering lead.
> Length: ~4500 words. Opinionated. Citations inline.

This document is the data-plane design bible for DaytoNah. It is opinionated because every "we'll see later" decision in networking ossifies into a six-month migration, and we'd rather pay one cost up front than ten later. Each section ends with a recommendation; the final section consolidates them into a Week-1 build plan.

---

## 1. Per-host VM networking: bridge vs routed

Firecracker's only network backend is a single-queue TUN/TAP device per virtio-net interface ([Firecracker network setup docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/network-setup.md)). That part is non-negotiable: every microVM gets one (or more) TAP on the host, and the host kernel decides what to do with frames that come out of those TAPs.

There are exactly two patterns that scale, and a third that doesn't:

### (a) The "Linux bridge with NAT" pattern (the demo pattern)

This is what every Firecracker tutorial teaches: `brctl addbr fcbr0`, give it `10.0.0.1/24`, attach `tap0..tapN`, NAT to `eth0` with `nftables masquerade`. Simple, works on a laptop, and the official `tc-redirect-tap` plus a `bridge` CNI chain is exactly this ([awslabs/tc-redirect-tap](https://github.com/awslabs/tc-redirect-tap), [firecracker-containerd networking docs](https://github.com/firecracker-microvm/firecracker-containerd/blob/main/docs/networking.md)).

Why it falls over at density:

- A Linux bridge is a software L2 switch. Every TAP is a port. The bridge floods unknown unicast and broadcasts (ARP, DHCP, IPv6 ND) to every port. With 1,000 TAPs on a single bridge, an ARP burst is 1,000 frame copies and 1,000 wakeups. The Vincent Bernat write-up on [Linux bridge isolation](https://vincent.bernat.ch/en/blog/2017-linux-bridge-isolation) and Julia Evans' [bridge primer](https://jvns.ca/blog/2021/01/19/day-41--trying-to-understand-what-a-bridge-is/) both call this out as the dominant failure mode.
- The bridge is a single FDB; learning churn under high VM creation/destruction (Firecracker can do 5 microVM mutations per host core per second per the [Firecracker design doc](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)) is wasted CPU.
- L2 sharing is a security smell: any compromise that lets one VM forge ARPs or send raw frames can MITM neighbors unless we layer `ebtables`/nftables bridge ACLs on every port. Doable, but more rules to get wrong.

This pattern is fine up to ~100 VMs/host. Beyond that, the broadcast tax becomes measurable and the security footprint grows.

### (b) The "routed, /32 per VM, no bridge" pattern (the Fly pattern)

This is what serious Firecracker operators do. Each VM gets a TAP that is **not** in any bridge; the host has a `/32` route saying "to reach `10.x.y.z`, send to `tap_<vmid>`." The VM and the TAP are on a tiny `/30` (or even use proxy-ARP / on-link with a single host-side address). There is no shared L2, so there is no broadcast domain, no FDB churn, no neighbor amplification.

The Red Hat introduction to [Linux interfaces for virtual networking](https://developers.redhat.com/blog/2018/10/22/introduction-to-linux-interfaces-for-virtual-networking) and the [SSH TAP routing instead of bridging](http://sgros.blogspot.com/2011/11/ssh-tap-tunnels-using-routing-instead.html) write-up both note that routing is preferable above ~100 endpoints because the kernel forwarding path is per-flow, not per-broadcast. Fly's published architecture confirms they run a routed, IPv6-first model; their [architecture doc](https://fly.io/docs/reference/architecture/) and [6PN post](https://fly.io/blog/incoming-6pn-private-networks/) describe per-host routing with eBPF doing the policy enforcement, no shared L2.

Concretely at 1000 TAPs/host:

- Bridge: kernel softirq stalls during ARP storms, per-VM RX latency spikes, FDB ages out and re-learns. Empirically painful past ~256 ports per bridge.
- Routed: the FIB scales to millions of entries; lookups are O(log n) on the LPM trie. No broadcasts to amplify. CPU stays flat with VM count.

### (c) Per-VM netns + veth + routing (the "tc-redirect-tap" pattern)

This is the production-grade variant of (b). Each VM lives in its own network namespace. Inside the netns, `tc-redirect-tap` mirrors a veth interface to a TAP using `tc` filters, so CNI plugins (which speak veth) can be reused for Firecracker (which only speaks TAP). The [tc-redirect-tap repo](https://github.com/awslabs/tc-redirect-tap) and the [firecracker-containerd networking doc](https://github.com/firecracker-microvm/firecracker-containerd/blob/main/docs/networking.md) describe this exact layout.

Pros: clean isolation boundary, every CNI plugin in the world works, easy to attach per-tenant rules to the netns. Cons: the `tc` mirror adds one extra packet copy and a bit more state. We pay maybe 5% throughput for a much cleaner mental model.

**Recommendation:** **Pattern (c)**. Per-VM netns, veth-to-TAP via `tc-redirect-tap`, host-side routed `/32` (IPv4) and `/128` (IPv6) entries. No shared bridge. This matches Fly's architecture and is the path of least regret at any scale beyond a single host.

---

## 2. IP allocation at scale

We will exhaust IPv4 the moment we get serious. Plan for it now.

### IPv4: only enough for outbound NAT

Use a single private `/16` per host (`100.64.0.0/16` from the CGNAT range works well; it's specifically reserved for service-provider infrastructure per RFC 6598 and won't collide with customers' on-prem). 65k VMs/host is more than we will ever pack. Each VM gets a `/30` carved out: `.0` network, `.1` host TAP side, `.2` VM, `.3` broadcast.

Critically, **VM IPv4 addresses are private and only used for NAT**. They are never advertised across hosts. Cross-host reach is IPv6-only.

### IPv6: the actual addressing plane

Take a single ULA `/48` from `fd00::/8` (per [RFC 4193 / Wikipedia ULA](https://en.wikipedia.org/wiki/Unique_local_address)) for the whole fleet, e.g. `fd:da:00::/48`. Carve it like Fly's 6PN does, embedding identifiers into the address itself ([Fly 6PN post](https://fly.io/blog/incoming-6pn-private-networks/)):

```
fd:da:HH:HH:TT:TT:VV:VV/128
       \___/ \___/ \___/
       host  tenant  vm
```

Where `HH:HH` is a 16-bit host ID, `TT:TT` is a 16-bit tenant ID, `VV:VV` is a 16-bit per-tenant VM ID. That's 2^16 hosts × 2^16 tenants × 2^16 VMs/tenant = plenty. Crucially, the address itself encodes routing and policy, so eBPF/iptables rules can match on prefix to enforce tenant boundaries without lookups (this is the trick Fly's eBPF policy programs exploit).

Use IPv6 link-local (`fe80::/10`) on the host-VM TAP for the next-hop. The VM auto-configures via SLAAC RA from the host's VM-agent. No DHCP daemon needed.

### MAC addresses

Per the [Firecracker network-setup docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/network-setup.md), the in-tree rootfs convention is `06:00:AC:10:00:02` where the last 4 bytes encode the IPv4. Locally administered prefix `06:` is fine. With our `100.64.x.y` plan, MAC becomes `06:00:64:40:XX:YY` derived from the v4. Deterministic, no allocator needed.

### Don't do flat L2

A single L2 bridge across many hosts (VXLAN, EVPN) tempts you to "just put all VMs on one big LAN". Don't. ARP/ND traffic at 100k+ neighbors is well-known to wedge ToRs. Routed L3-everywhere is the only sane plane.

---

## 3. Egress NAT, bandwidth limits, abuse controls

### Masquerade

Per-host nftables masquerade from the VM netns to `eth0` is straightforward ([nftables NAT wiki](https://wiki.nftables.org/wiki-nftables/index.php/Performing_Network_Address_Translation_(NAT))):

```
table ip nat {
  chain postrouting { type nat hook postrouting priority 100;
    oifname "eth0" masquerade
  }
}
```

We want one table per host, one rule per VM netns is unnecessary because the netns itself contains the VM's traffic. The host-level POSTROUTING fires when the packet leaves `eth0`.

### Per-VM bandwidth limits

Three options:

1. **Firecracker built-in token bucket** ([Firecracker design doc](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)). Two buckets per virtio-net device: bytes/sec and ops/sec, with refill-rate, burst, and initial value. This runs inside the VMM, before the packet ever hits the host kernel. **Lowest overhead.** Use this as the primary mechanism.
2. **`tc qdisc` HTB on the TAP**. Lets us enforce host-wide policies and shape per-tenant aggregates. Use this as a second layer for tenant-level (not VM-level) caps.
3. **nftables `limit rate`**. Coarse, mostly for SYN flood / DNS amp protection. Not for per-VM bandwidth.

**Layered design:** Firecracker token bucket on each VM (e.g. 50 Mbps default, 200 Mbps burst, configurable per plan tier). `tc HTB` on the host's `eth0` egress with a class per tenant, summing the per-VM allowances and capping at the tenant's contracted total.

### Egress filtering

Mandatory deny list, applied in the host's forwarding chain (the VM's netns has no choice but to traverse it). Per [Wiz on SSRF](https://www.wiz.io/academy/application-security/server-side-request-forgery), [Stytch on SSRF defense](https://stytch.com/blog/securing-identity-apis-against-ssrf/), and [Ajitabh Pandey on metadata blocking](https://ajitabhpandey.info/2026/04/blocking-metadata-access-a-simple-ssrf-hardening-win/):

```
# IPv4 deny set
- 169.254.0.0/16   # link-local incl. cloud metadata 169.254.169.254
- 10.0.0.0/8       # RFC1918
- 172.16.0.0/12
- 192.168.0.0/16
- 100.64.0.0/10    # CGNAT incl. our own VM net
- 127.0.0.0/8      # loopback
- 0.0.0.0/8        # this network
# IPv6 deny set
- ::1/128, fc00::/7, fe80::/10, ::/128
```

Block outbound TCP/25 (SMTP). Every cloud blocks it: [AWS](https://repost.aws/knowledge-center/ec2-port-25-throttle), [DigitalOcean](https://docs.digitalocean.com/support/why-is-smtp-blocked/), [Azure](https://4sight.cloud/clusters/channel-partner/blog/the-legacy-of-smtp-%E2%80%9Cport-25%E2%80%9D-support-in-azure-virtual-machines). Per Spamhaus, [over 80% of spam originates from cloud servers](https://www.spamhaus.org/restrict-port-25/). New accounts also have port 587/465 rate-limited until manually reviewed.

Also block: outbound TCP/22 to RFC1918 (no internal SSH scanning), outbound to other DaytoNah hosts' management interfaces, outbound to cloud-provider metadata endpoints in *other* clouds (`metadata.google.internal`, etc., via DNS sinkhole).

Important bypass to defend against: the metadata IP can be expressed as `169.254.169.254`, `2852039166` (decimal), `0xA9FEA9FE` (hex), or octal forms. nftables natively normalizes these but our DNS resolver must too — pin the resolver to one we control.

### Per-tenant egress quotas

Use `nftables` counters keyed on the source `/128` prefix (tenant bits), exported to Prometheus every 15s. A small Go/Rust daemon ("egress-cop") reads totals, and when a tenant blows their quota it adds a `drop` rule. Tracking per-VM is too granular; per-tenant is the unit users pay for.

### Abuse signal: what to alarm on

Cribbing from the cryptojacking detection literature ([Datadog](https://www.datadoghq.com/blog/cryptomining-detection-rule/), [Logpoint](https://logpoint.com/en/blog/uncovering-illegitimate-crypto-mining-activity)):

- Long-lived TCP to known stratum pools (load a feed daily).
- DNS to `*.pool.*`, `*.xmr.*`, `*.miner.*`.
- Outbound to Tor entry guards (load Tor consensus).
- Sustained >50% of cap egress for >10 min from any single VM.
- Unusual port distribution (e.g., a VM that has never spoken to port 443 suddenly spraying SYNs across the internet).

Trigger: throttle to 1 Mbps, page on-call, suspend tenant after second offense. This is the model E2B and Modal both use ([E2B internet access docs](https://e2b.dev/docs/sandbox/internet-access), [Modal sandbox networking](https://modal.com/docs/guide/sandbox-networking)).

---

## 4. Inbound public ingress: the HTTPS proxy fleet

User-facing requirement: `https://<sandboxId>-<port>.sb.daytonah.com` with WebSocket support, optional auth tokens, and the cert for `*.sb.daytonah.com` working everywhere.

### TLS strategy: single wildcard cert via DNS-01, period.

The math kills any per-subdomain plan. Let's Encrypt rate limits ([Let's Encrypt rate limits](https://letsencrypt.org/docs/rate-limits/)) cap us at 50 certs/registered-domain/week. With (eventually) millions of sandbox-port combos, that's a non-starter. The [skeptrune wildcard TLS write-up](https://www.skeptrune.com/posts/wildcard-tls-for-multi-tenant-systems/) and [DCHost's analysis](https://www.dchost.com/blog/en/dodging-the-wall-how-i-avoid-lets-encrypt-rate-limits-with-sans-wildcards-and-calm-acme-automation/) both land on the same answer: **one wildcard cert per zone, DNS-01 challenge.**

So: one cert for `*.sb.daytonah.com`, renewed every 60 days via Cloudflare DNS API (or Scaleway DNS, or Route53 — whichever we run our zone in). The cert lives in a shared K/V (Redis or SQLite-replicated) and every edge proxy reads it. 

We do **not** want on-demand TLS as the primary path, because it complicates cold-start (first request to a new sandbox waits for ACME). On-demand TLS via Caddy ([Caddy on-demand TLS docs](https://caddyserver.com/docs/automatic-https)) is the right tool for *user-supplied custom domains* (`my.brand.com → my-sandbox`), where each domain genuinely needs its own cert — but that's a v2 feature. Caddy's on-demand TLS is rate-limited to 10 attempts per ACME account per 10 seconds and requires an `ask` endpoint to gate which domains it will provision for; very useful for v2.

Note `sb.daytonah.com` is a single label deep, so `*.sb.daytonah.com` covers `<anything>.sb.daytonah.com` but not `<a>.<b>.sb.daytonah.com`. Our scheme `<sandboxId>-<port>.sb.daytonah.com` is one label, fine.

### Routing: SNI extraction → lookup → reverse-proxy with WS

The flow:

1. Client opens TCP/443, sends TLS ClientHello with SNI `abc123-3000.sb.daytonah.com`.
2. Edge proxy parses SNI, splits on `-`: sandbox `abc123`, port `3000`.
3. Lookup `abc123` in service catalog: returns `host=h7.fra.daytonah.internal, vmip=fd:da:0007:00a3:0001::/128`.
4. (If sandbox marked auth-required) parse `Authorization` header or `?token=` query, validate against catalog's stored token (or a JWT signature with key id from the catalog).
5. Open TCP to `h7.fra.daytonah.internal:443` (or to the WireGuard overlay IP — see §5), send the original TLS ClientHello, terminate or pass through, proxy the HTTP/1.1 or HTTP/2 stream to the VM's port.
6. WebSocket: on `Upgrade: websocket`, switch to bidirectional binary copy. Both Caddy and Pingora handle this transparently.

### Candidate proxy comparison

| Proxy | Pros | Cons | Verdict for us |
|---|---|---|---|
| **Caddy** | Best-in-class auto-TLS, native HTTP/3, on-demand TLS for v2 custom domains, configurable in JSON via API, 22% faster than nginx on small files in [2026 benchmarks](https://www.techplained.com/caddy-vs-nginx), excellent WS, [4x simpler config](https://manishrjain.com/reverse-proxy-caddy-nginx). | Go GC means tail-latency spikes vs Rust; less raw throughput than Pingora. | **Yes for week 1.** |
| **Pingora (Cloudflare)** | Rust, 70% less CPU than nginx at Cloudflare scale, multi-threaded with shared connection pool (vs nginx's per-worker pools fragmenting reuse), zero crashes at trillions of req/d ([How we built Pingora](https://blog.cloudflare.com/how-we-built-pingora-the-proxy-that-connects-cloudflare-to-the-internet/)). | Library, not a server — we'd write significant glue code. No built-in ACME. | **v2.** Migrate when Caddy becomes a tail-latency or memory bottleneck. |
| **NGINX + Lua** | Mature, well-known, OpenResty for dynamic SNI lookup. | Per-worker connection pool fragmentation hurts upstream reuse at scale. Config reload model is awkward for 100k routes. | No. |
| **Envoy** | Excellent xDS dynamic config, used by E2B per [E2B grpc proxy package](https://pkg.go.dev/github.com/e2b-dev/infra/packages/shared/pkg/grpc/proxy). | Heavyweight, complex to operate, control plane needs careful design. | Overkill until we need a real service mesh. |
| **Custom Bun** | Easiest dev velocity, native WS, [1.2M concurrent connections vs Node 680k](https://tech-insider.org/bun-vs-nodejs-2026/), [7x req/s vs Node ws on simple workloads](https://lemire.me/blog/2023/11/25/a-simple-websocket-benchmark-in-javascript-node-js-versus-bun/). | TLS termination in JS is slower than OpenSSL/BoringSSL; GC tail latency; not battle-tested as edge proxy. | No for the public TLS terminator. **Maybe** for the internal token-validation/API layer behind the proxy. |
| **Custom Rust** | Total control, best perf. | Three engineer-quarters before parity with Caddy. | No. v3 if ever. |

**Recommendation: Caddy v2 in front, with a Caddyfile generated from the service catalog.** Use Caddy's [JSON config API](https://caddyserver.com/docs/automatic-https) to push route changes without reload (Caddy supports zero-downtime config updates; it diffs and only re-binds what changed). Wildcard cert via the `acme-dns-cloudflare` or built-in DNS provider plugin.

Single Caddy process per edge node handles ~50k concurrent WS connections comfortably on a 16-core box; we can scale horizontally trivially because the catalog is the source of truth.

---

## 5. Edge → host → VM forwarding

Once the edge knows `host=H, vm=V, port=P`:

### Option A: L7 re-proxy at the host

Edge → Host's local Caddy/Pingora → VM's port. Adds a hop, parses HTTP twice. Latency: +1-2ms. Lets us do per-host policy (auth, logging) but we already did that at the edge.

### Option B: TCP through to host, host iptables DNAT to VM

Edge opens TCP to `H:port_alloc` where `port_alloc` is a host-side ephemeral allocated for the (vm, vm_port) pair. Host has a DNAT rule `H:port_alloc → vm_ip:P`. Per the [nftables port forwarding docs](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/7/html/security_guide/sec-configuring_port_forwarding_using_nftables), this is one rule per active route. Latency: +0.1ms (just netfilter conntrack). Stateless from the proxy's perspective; the host is just a router.

### Option C: Direct IPv6 from edge to VM via overlay

Both edge and host are nodes on a WireGuard mesh. Each VM has a globally-unique-within-fleet ULA `/128`. The edge proxies the TCP connection to `[fd:da:HHHH:TTTT:VVVV::]:port`, and the kernel's WireGuard route sends it to the right host, where eBPF redirects to the right TAP/netns. This is **exactly Fly's model** — see [Fly architecture](https://fly.io/docs/reference/architecture/) and the [Fly 6PN post](https://fly.io/blog/incoming-6pn-private-networks/) on using WireGuard cryptokey routing as the IPv6 routing protocol.

The Fly approach uses BPF programs to "statically route IPv6 packets along the internal WireGuard mesh and ensure customers can't hop into different organizations." We can do exactly this with a much simpler nftables ruleset since we have far fewer hosts at start.

**Recommendation:** **Option C (WireGuard mesh, IPv6 routing).** Specifically:

- WireGuard between every edge node and every host, full mesh. With <100 nodes total, a full mesh is trivial; Fly's [JIT WireGuard post](https://fly.io/blog/jit-wireguard-peers/) describes the pain of mesh size only at >1000 peers.
- Each host announces (via service catalog, not BGP) the `/64`s of VMs it hosts. The edge's routing table is "ULA prefix → wg peer."
- The edge proxy `connect()`s to `[vm_ula]:port`. The kernel routes through WireGuard. The host receives, routes to the VM netns, the VM receives on its TAP.
- One TLS termination (at edge), one TCP hop. Latency overhead vs direct: ~0.5ms mesh + 0.1ms route. Very acceptable.
- Bonus: WS upgrades just work because the kernel is doing pure TCP forwarding once the proxy's `connect()` is up.

This is also our story for **multi-region**: a Frankfurt edge can reach an Amsterdam host's VM by the same IPv6 + WG path.

---

## 6. SSH access design

Three families, with non-trivial trade-offs:

### (a) sshd in every VM, edge SSH proxy demuxes by hostname

User runs `ssh user@abc123.ssh.daytonah.com`. Edge listens on TCP/22, parses the SSH banner — wait, SSH doesn't do SNI. Two viable demux mechanisms:

- **Per-sandbox port allocation**: `ssh -p 30001 user@ssh.daytonah.com`. Ugly UX.
- **SSH ProxyCommand on user side**: `ssh -o ProxyCommand="openssl s_client -connect ssh.daytonah.com:443 -servername abc123.ssh.daytonah.com -quiet" user@abc123`. Wraps SSH in TLS, edge does SNI demux, decapsulates. This is the [sish approach](https://github.com/antoniomika/sish), which supports SNI-based forwarding for SSH. Non-trivial client-side config.
- **HAProxy SSH banner sniffing**: HAProxy can route SSH by reading the first bytes ([HAProxy SSH routing post](https://www.haproxy.com/blog/route-ssh-connections-with-haproxy)), but the SSH banner doesn't carry a hostname, so this needs CONNECT-style preamble.

Pros: standard `sshd`, full SCP/SFTP/port-forward support, users' existing SSH configs and keys work.
Cons: every VM runs sshd (memory, attack surface, key mgmt), plus the demux problem.

### (b) No sshd in VM; broker exec's into the VM via vsock

User SSHes to `ssh user@<sandboxId>@ssh.daytonah.com`. Edge runs an SSH server (built on `golang.org/x/crypto/ssh` or Russh) that, after auth, looks up the sandbox, opens a vsock to the host's vm-agent, and runs `/bin/bash` inside the VM. Stdin/stdout streamed.

Pros: zero attack surface inside the VM (no sshd, no users db, no keys). Auth/audit at the broker, single chokepoint. SCP/SFTP can be implemented as file ops over vsock. Works behind any NAT because the *host* is what's reachable, not the VM.
Cons: not standard SSH semantics — `ssh -L`/`-R` port forwards need explicit support; `rsync`'s `-e ssh` over a non-pty channel needs care; keystroke latency adds the host hop.

### (c) Both

Default to (b) for simplicity and security. Users who explicitly enable "raw SSH" get sshd in their VM, exposed via (a)'s SNI-demuxed proxy. (b) for 95% of users, (a) for power users who need exotic SSH features.

**Recommendation: start with (b) only.** It is what [E2B's gRPC over HTTPS](https://pkg.go.dev/github.com/e2b-dev/infra/packages/shared/pkg/grpc/proxy) and [Modal's authenticated WS](https://modal.com/docs/guide/sandbox-networking) do, philosophically. We expose a "shell" subcommand in our CLI: `daytonah shell <sandboxId>` opens a WS-tunneled PTY to the in-VM agent over vsock. We don't pretend to be SSH. We can also expose this same thing through a tiny SSH-protocol-compatible broker (b) so people can `ssh sandbox@daytonah.com -p 2222` from random tools.

We add (a) raw sshd as an opt-in capability in v2.

---

## 7. Host-to-VM control channel

Three contenders for in-host VMM ↔ guest-agent control:

| Channel | Pros | Cons |
|---|---|---|
| **vsock** | No IP, no MAC, kernel-managed CID. Cleanly separated from network plane. Multiplex many ports over one device. ([Firecracker vsock docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)) | Slightly less tooling than TCP. |
| **virtio-serial** | Even simpler, just a char device. | Single channel, no multiplex, byte-stream only. |
| **In-band TCP** | Standard sockets. | Requires the network plane to be up; mixing data and control plane is a smell; routing/firewall can block your own control channel. |

vsock wins, hands down. It's what AWS uses for the Firecracker enclaves API, what KubeVirt uses for `virtctl console`, and what every modern hypervisor agent (qemu-guest-agent included) prefers. Per the [Firecracker vsock docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md), each guest gets a CID (any value 3..2^32-1; host is always 2). The host sees a single AF_UNIX socket per VM (e.g. `/var/run/daytonah/vms/<id>/vsock.sock`); guest port multiplexing is `<sock_path>_<port>`. Auth is filesystem perms.

**CID allocation:** simplest scheme is `CID = vm_short_id + 100`, where `vm_short_id` is a per-host 24-bit counter. CIDs only need uniqueness per host. We never expose CIDs to users.

**What goes over vsock:**
- gRPC channel for `exec`, `read_file`, `write_file`, `kill`, `register_port`, `health`.
- Bidirectional log/event stream.
- The PTY for in-browser/SSH-broker terminals.

The in-VM agent is a tiny static Go/Rust binary in the rootfs init, pinned to listen on vsock port 8000. Host-agent (one per host) is a Go service that maintains one gRPC connection per running VM.

---

## 8. Multi-tenant network isolation on the host

Three approaches, increasing in heaviness:

1. **Shared L3, nftables ACLs by source prefix.** Cheap. The IPv6 prefix encodes the tenant; one rule like `ip6 saddr fd:da:0:0:TTTT::/80 ip6 daddr fd:da:0:0:TTTT::/80 accept; drop` per tenant. Scales but rule-set grows linearly.
2. **Per-tenant network namespace on the host.** All a tenant's VMs' netns are children of a per-tenant netns; the per-tenant netns has its own egress rules, its own quota counter. Cleaner accounting, but netns-in-netns is awkward; instead: per-VM netns, all bridged inside a per-tenant veth-bridge inside a per-tenant netns. Heavyweight.
3. **Per-tenant VRF (Virtual Routing and Forwarding).** Per the [kernel VRF docs](https://docs.kernel.org/networking/vrf.html) and [Red Hat overview](https://developers.redhat.com/articles/2025/01/08/overview-virtual-routing-and-forwarding-vrf-linux), VRFs give each tenant their own routing table on the same host without netns gymnastics. L2 unaffected. Allows overlapping IPs (e.g., every tenant's VM #1 could be `10.0.0.2`).

For DaytoNah's requirement ("no cross-tenant traffic by default"), option 1 is enough at week 1: an nftables `set` of allowed `(src_tenant_prefix, dst_tenant_prefix)` pairs, default-deny inter-tenant. We add VRFs only if a tenant demands BYO-IP.

We also use **eBPF cgroup egress filters** (the way Cilium and [Cilium's host firewall](https://docs.cilium.io/en/latest/security/host-firewall/) do it) to enforce policy at the socket layer too — defense in depth.

---

## 9. Tenant-internal multi-VM private networking

A user wants three sandboxes that can talk to each other (but no other tenant's). Two options:

### (a) Just allow it via the per-tenant ACL

Because tenant `T` has IPv6 prefix `fd:da:0:0:TTTT::/80`, an nftables rule `accept ip6 saddr T_prefix ip6 daddr T_prefix` lets all of `T`'s VMs talk to each other across hosts (the WireGuard mesh handles transport). Each VM resolves siblings via internal DNS: `vm2.t.daytonah.internal → fd:da:HHHH:TTTT:0002::`. Identical to Fly's 6PN ([Fly 6PN post](https://fly.io/blog/incoming-6pn-private-networks/)).

### (b) Per-tenant overlay (Tailscale/Headscale)

Run a [Headscale](https://github.com/juanfont/headscale) tailnet per tenant. Each VM is a Tailscale node. Pros: works even if VMs are on customer hardware later; enforced via WireGuard + ACLs that customers can edit themselves. Cons: per-tenant control-plane; extra hop; another binary in the rootfs.

**Recommendation: (a) for week 1.** It's free, fast, and indistinguishable from (b) from a user POV. The "WireGuard mesh between hosts + IPv6 ULA + nftables tenant filter" stack is one design. We can add a "Tailscale-compatible overlay" as a **product feature** later (call it "DaytoNah Mesh") backed by Headscale, when a customer asks for it.

---

## 10. Multi-region / geo-routing

What Fly does: BGP anycast IPs announced from every PoP, fly-proxy at every edge, WireGuard backhaul to wherever the VM is ([Fly architecture](https://fly.io/docs/reference/architecture/), [How Fly does routing](https://www.youtube.com/watch?v=7BcFtzRN0k0)). This is excellent and we cannot have it in week 1: BGP requires IP space we own (or a transit provider that agrees), peering relationships, and operational maturity we lack.

Options ranked by week-1 realism:

1. **Single region + GeoDNS pointing to it (week 1).** One Scaleway region (Paris or Amsterdam). Wildcard CNAME or A record. Done.
2. **Multi-region with GeoDNS (month 3).** Cloudflare LB or Route53 latency-based routing across our own edge fleets in 2-3 regions. Per the [Catchpoint anycast guide](https://www.catchpoint.com/dns-monitoring/dns-anycast) and [matt gadient's GeoDNS vs Anycast test](https://mattgadient.com/i-tested-geodns-vs-anycast-for-websites-so-which-one-is-better/), GeoDNS is within ~20ms of anycast in practice — fine.
3. **Anycast (year 2).** Get our own /24 IPv4 and /48 IPv6, peer with transit, announce from all sites. Run a cluster of edge nodes per region all bound to the anycast VIP. This is a quarter of work to do well.

**Cloudflare in front** is a pragmatic shortcut: orange-cloud `*.sb.daytonah.com`, get free anycast + DDoS + L7 WAF, and set our origin to a regional edge. Caveat: Cloudflare has terms about disproportionate non-HTML traffic (large WS streams, big binary uploads) that *can* trigger their abuse review. Read the AUP, contact sales if we'll do >100TB/month through them. Otherwise we run Caddy on bare anycast later.

**Recommendation:** Week 1 — single Scaleway region (par2 or ams1), CNAME `*.sb.daytonah.com → edge.daytonah.com`, edge.daytonah.com is a small Caddy fleet (3 nodes for HA). Cloudflare in front for DDoS only (DNS only, no proxy) so we don't pay their per-byte tax.

---

## 11. DDoS, abuse, AUP

Layers, from outer to inner:

1. **Cloudflare in front (DNS-only or full proxy).** Free L3/4 absorption. If we full-proxy, we get L7 WAF, but pay bandwidth.
2. **Scaleway DDoS Protection.** Per [Scaleway's DDoS page](https://www.scaleway.com/en/dedibox/ddos-protection/), basic Arbor protection is included free with Dedibox/Elastic Metal. Advanced tier is €20/mo/server; activate it from day 1 on the edge nodes. Curative tier (€70/mo) is for known-targeted servers — we can defer.
3. **nftables synflood/connlimit on edge.** `tcp flags syn limit rate over 50/second` per source `/24`.
4. **Token-bucket rate-limit at Caddy.** Per-token (auth header) and per-IP. Caddy's `caddy-ratelimit` plugin handles this.
5. **Per-tenant API quota.** At the catalog/control-plane API layer, not the data plane.
6. **Egress AUP enforcement** (see §3): outbound port 25, scanning patterns, mining pool DNS, etc.
7. **Abuse reporting.** `abuse@daytonah.com`, monitored. Documented takedown SLA (12h ack, 48h action). Standard for hosting.

We pre-publish an AUP. Mining is forbidden. SSRF research is forbidden against third parties (we do allow it inside DaytoNah-owned test targets that we'll publish). DDoS is forbidden (sandboxes shouldn't generate sustained traffic patterns suggestive of attacking other targets — automated detection covered in §3).

---

## 12. Concrete week-1 design

The shipping list:

| Layer | Choice | Rationale |
|---|---|---|
| **Per-host VM net** | tc-redirect-tap, per-VM netns, routed (no bridge) | §1c. Fly's pattern, scales. |
| **Subnet plan** | IPv4 `100.64.0.0/16` per host (NAT only); IPv6 ULA `fd:da::/48` for the fleet, embed host/tenant/vm in address | §2. CGNAT keeps us off RFC1918 collisions; ULA + embedded routing matches Fly 6PN. |
| **Egress** | nftables masquerade + Firecracker token bucket + tc HTB per-tenant + deny-list (RFC1918, link-local, port 25) | §3. Three layers, defense in depth. |
| **Edge proxy** | Caddy v2, single wildcard `*.sb.daytonah.com` cert via DNS-01 (Cloudflare DNS API), JSON config pushed from catalog | §4. Best ratio of operability to performance. |
| **Edge → host transport** | WireGuard full mesh, IPv6 ULA routing, kernel TCP forwarding (no second L7 hop) | §5. Fly's pattern, +0.5ms vs direct. |
| **SSH** | Web-PTY over WSS via vsock-to-in-VM-agent. Optional SSH-broker mode in v1.5. No sshd in VMs at launch. | §6. Smallest attack surface. |
| **Control channel** | vsock, gRPC, in-VM agent on CID `vm_short_id+100`, port 8000 | §7. Right tool. |
| **Tenant isolation** | Shared L3, nftables ACL on IPv6 prefix bits + eBPF cgroup egress | §8. Cheap and effective. |
| **Inter-VM (same tenant)** | Allowed by default within tenant prefix; DNS at `*.t<id>.daytonah.internal` | §9. |
| **Multi-region** | Single region (par2). Cloudflare DNS-only in front. | §10. |
| **DDoS** | Scaleway Arbor "Advanced" tier on edge nodes; Caddy ratelimit; per-token quotas | §11. |

### Explicit v2/v3 deferrals

- BGP anycast (need our own ASN + IP space).
- Live VM migration across hosts.
- Multi-region active-active with cross-region private networking.
- BYO custom domains with on-demand TLS for `<custom>.com → sandbox`.
- Per-tenant Headscale tailnets as a paid feature.
- Pingora migration for the edge once Caddy hits perf ceilings.
- Per-tenant VRFs for BYO-IP customers.
- Encrypted in-rest VM disk on the same wire (orthogonal, but related).

### What we explicitly are NOT doing

- No shared bridge across VMs. Ever.
- No flat L2 across hosts (no VXLAN/EVPN today).
- No public IPv4 per VM (we don't have enough, and nobody needs it).
- No exposing the metadata IP to VMs.
- No sshd in the default VM image.
- No per-subdomain certificates.
- No L7 re-proxy at the host (edge proxy → kernel forward → VM is enough).

---

## ASCII data plane diagrams

### HTTPS / WSS data path

```
                     Internet
                        |
                        | DNS: *.sb.daytonah.com  CNAME -> edge.daytonah.com
                        | (Cloudflare DNS, no proxy)
                        v
              ┌──────────────────────┐
              │   Scaleway DDoS      │   (Arbor, transparent)
              └──────────┬───────────┘
                         |
                         v
              ┌──────────────────────┐
              │  Edge node (Caddy)   │   1..N edge servers in one region.
              │                      │   Holds wildcard *.sb.daytonah.com cert.
              │  - TLS terminate     │   nftables rate-limit, syn-cookies.
              │  - Parse SNI:        │   Reads catalog (Redis) for routes.
              │    abc123-3000.sb... │
              │  - Lookup catalog →  │
              │    host=h7,vm=fdaa…  │
              │  - Auth (if marked)  │
              │  - HTTP/WS upgrade   │
              └──────────┬───────────┘
                         |
                         |  TCP to [fd:da:0007:00a3:0001::]:3000
                         |  via WireGuard mesh (kernel route)
                         v
              ┌──────────────────────┐
              │   Host h7 (Scaleway  │
              │   Elastic Metal)     │
              │                      │
              │   Kernel route:      │
              │   fd:da:HHHH::/64    │
              │     -> dev tap-vmX   │
              │   (per-VM netns,     │
              │    tc-redirect-tap)  │
              └──────────┬───────────┘
                         |
                         v
              ┌──────────────────────┐
              │  Firecracker microVM │
              │  - virtio-net (TAP)  │
              │  - User process      │
              │    listens :3000     │
              └──────────────────────┘
```

### SSH / Web-terminal data path (default: vsock-broker model)

```
                  User's browser / ssh client
                              |
                              | WSS to wss://shell.daytonah.com/<sandboxId>
                              | (or: ssh user@<sandboxId>@ssh.daytonah.com :2222)
                              v
              ┌──────────────────────┐
              │  Edge SSH-broker     │   Authenticates user (token / SSH key).
              │  + Web-PTY gateway   │   Catalog lookup for sandbox location.
              │  (Caddy + tiny Go    │   No sshd is contacted.
              │   broker)            │
              └──────────┬───────────┘
                         |
                         |  gRPC over WireGuard mesh
                         |  to host h7's vm-agent control API
                         v
              ┌──────────────────────┐
              │  Host h7 vm-agent    │   One process per host.
              │  (Go service)        │   Holds open vsock to every running VM.
              │                      │   Forwards Exec/PTY/IO over vsock.
              └──────────┬───────────┘
                         |
                         |  AF_VSOCK to CID=vm_short_id+100, port=8000
                         |  (multiplexed gRPC)
                         v
              ┌──────────────────────┐
              │  Firecracker microVM │
              │  init -> vm-agent    │   Tiny static binary in rootfs.
              │    listens vsock     │   Spawns /bin/bash with PTY,
              │  - PTY → vsock       │   pipes to vsock stream.
              │    stream            │
              └──────────────────────┘
```

---

## Sources

- [Firecracker network setup](https://github.com/firecracker-microvm/firecracker/blob/main/docs/network-setup.md) — TAP devices, MAC convention, NAT vs bridge guidance.
- [Firecracker design doc](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md) — token-bucket rate limiting, mutation rate, microVM density.
- [Firecracker vsock doc](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md) — CIDs, UDS path, port multiplexing.
- [Firecracker prod-host-setup](https://github.com/firecracker-microvm/firecracker/blob/main/docs/prod-host-setup.md) — production hardening guidance.
- [tc-redirect-tap CNI plugin](https://github.com/awslabs/tc-redirect-tap) — per-VM netns + tc mirroring pattern.
- [firecracker-containerd networking](https://github.com/firecracker-microvm/firecracker-containerd/blob/main/docs/networking.md) — production networking layout.
- [Fly.io architecture](https://fly.io/docs/reference/architecture/) — anycast, fly-proxy, WG backhaul.
- [Fly.io 6PN private networking](https://fly.io/blog/incoming-6pn-private-networks/) — IPv6 ULA per-instance addressing, eBPF policy, organization isolation.
- [Fly.io JIT WireGuard](https://fly.io/blog/jit-wireguard-peers/) — WireGuard peer mgmt at scale.
- [Fly.io IPv6 WireGuard peering](https://fly.io/blog/ipv6-wireguard-peering/) — mesh design.
- [Fly.io routing video](https://www.youtube.com/watch?v=7BcFtzRN0k0) — anycast/BGP overview.
- [E2B internet access docs](https://e2b.dev/docs/sandbox/internet-access) — public URL format, allow/deny lists, traffic tokens.
- [E2B grpc proxy package](https://pkg.go.dev/github.com/e2b-dev/infra/packages/shared/pkg/grpc/proxy) — proxy implementation hints.
- [Modal sandbox networking](https://modal.com/docs/guide/sandbox-networking) — per-sandbox egress allowlist, connect tokens.
- [How we built Pingora (Cloudflare)](https://blog.cloudflare.com/how-we-built-pingora-the-proxy-that-connects-cloudflare-to-the-internet/) — design, perf, threading model.
- [Pingora repo](https://github.com/cloudflare/pingora) — source.
- [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https) — on-demand TLS, ask endpoint, wildcard via DNS-01, rate limits.
- [Caddy on-demand TLS feature page](https://caddyserver.com/on-demand-tls).
- [Caddy vs Nginx 2026 benchmark](https://www.techplained.com/caddy-vs-nginx) and [Manish Jain's 4x reverse proxy comparison](https://manishrjain.com/reverse-proxy-caddy-nginx).
- [Bun WebSocket benchmark (Lemire)](https://lemire.me/blog/2023/11/25/a-simple-websocket-benchmark-in-javascript-node-js-versus-bun/) — perf vs Node.
- [Bun vs Node.js 2026](https://tech-insider.org/bun-vs-nodejs-2026/) — concurrent connections.
- [sish](https://github.com/antoniomika/sish) — SSH-tunneled HTTPS/WSS/TCP with SNI demux.
- [HAProxy SSH routing](https://www.haproxy.com/blog/route-ssh-connections-with-haproxy) — banner-based SSH routing.
- [Teleport bastion docs](https://goteleport.com/docs/reference/architecture/proxy/) — proxy architecture.
- [Wiz on SSRF](https://www.wiz.io/academy/application-security/server-side-request-forgery), [Stytch on SSRF defense](https://stytch.com/blog/securing-identity-apis-against-ssrf/), [Ajitabh Pandey on metadata blocking](https://ajitabhpandey.info/2026/04/blocking-metadata-access-a-simple-ssrf-hardening-win/) — egress filtering.
- [Spamhaus port 25 restriction](https://www.spamhaus.org/restrict-port-25/) — why every cloud blocks SMTP outbound.
- [AWS port 25 throttle](https://repost.aws/knowledge-center/ec2-port-25-throttle), [DigitalOcean SMTP block](https://docs.digitalocean.com/support/why-is-smtp-blocked/) — industry standard.
- [nftables NAT wiki](https://wiki.nftables.org/wiki-nftables/index.php/Performing_Network_Address_Translation_(NAT)) and [Red Hat nftables port forward](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/7/html/security_guide/sec-configuring_port_forwarding_using_nftables).
- [Linux VRF kernel docs](https://docs.kernel.org/networking/vrf.html), [Red Hat VRF overview](https://developers.redhat.com/articles/2025/01/08/overview-virtual-routing-and-forwarding-vrf-linux) — multi-tenant routing tables.
- [Cilium host firewall](https://docs.cilium.io/en/latest/security/host-firewall/), [Cilium egress gateway](https://cilium.io/use-cases/egress-gateway/) — eBPF policy enforcement.
- [Headscale](https://github.com/juanfont/headscale) — self-hosted Tailscale control server for v2 per-tenant overlays.
- [Let's Encrypt rate limits](https://letsencrypt.org/docs/rate-limits/) — 50 certs/domain/week.
- [Skeptrune wildcard TLS for multi-tenant](https://www.skeptrune.com/posts/wildcard-tls-for-multi-tenant-systems/) and [DCHost on Let's Encrypt rate avoidance](https://www.dchost.com/blog/en/dodging-the-wall-how-i-avoid-lets-encrypt-rate-limits-with-sans-wildcards-and-calm-acme-automation/) — wildcard strategy.
- [Catchpoint DNS anycast guide](https://www.catchpoint.com/dns-monitoring/dns-anycast), [Matt Gadient GeoDNS vs Anycast](https://mattgadient.com/i-tested-geodns-vs-anycast-for-websites-so-which-one-is-better/) — multi-region routing.
- [IPv6 Unique Local Addresses (Wikipedia)](https://en.wikipedia.org/wiki/Unique_local_address) — fc00::/7 / fd00::/8.
- [Vincent Bernat on Linux bridge isolation](https://vincent.bernat.ch/en/blog/2017-linux-bridge-isolation), [Julia Evans on Linux bridges](https://jvns.ca/blog/2021/01/19/day-41--trying-to-understand-what-a-bridge-is/), [Red Hat virtual networking interfaces](https://developers.redhat.com/blog/2018/10/22/introduction-to-linux-interfaces-for-virtual-networking) — bridge vs route trade-offs.
- [Scaleway DDoS protection](https://www.scaleway.com/en/dedibox/ddos-protection/), [Scaleway Elastic Metal pricing](https://www.scaleway.com/en/pricing/elastic-metal/) — Arbor, premium bandwidth options.
- [Datadog crypto-mining detection rules](https://www.datadoghq.com/blog/cryptomining-detection-rule/), [Logpoint crypto detection](https://logpoint.com/en/blog/uncovering-illegitimate-crypto-mining-activity) — abuse signals.
- [Firecracker NSDI 2020 paper](https://www.usenix.org/system/files/nsdi20-paper-agache.pdf) — the canonical scaling reference.
