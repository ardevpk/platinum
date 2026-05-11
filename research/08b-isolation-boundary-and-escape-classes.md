# 08b — Isolation Boundary & Escape Classes (Deep Dive)

*Status: synthesized May 2026. Companion to 08-security-threat-model.md. This file answers exactly two questions in depth: (1) what can actually pop our isolation, and (2) what's the blast radius when it does. Plus the honest customer-facing message.*

---

## 0. TL;DR

**Firecracker is not magic.** It is a categorically better isolation boundary than containers, but it is not "zero-day-proof." The right mental model:

- **Container/Docker:** untrusted code shares the host kernel syscall surface. Any Linux kernel privilege-escalation = direct path to host. The 2024–2025 runc CVE trio (CVE-2024-21626, CVE-2025-31133, CVE-2025-52565, CVE-2025-52881) showed how cheap container escape continues to be.
- **Firecracker microVM:** untrusted code runs against its **own guest kernel**. Host only sees the **KVM + Firecracker VMM + jailer** boundary. A guest kernel zero-day usually compromises only the guest VM. Host escape requires breaking *another* layer (KVM, Firecracker VMM, or jailer/seccomp).

**Realistic escape classes, ranked by likelihood:**

| Bug class | Blast radius | Frequency in the wild |
|---|---|---|
| Our own infra bug (proxy / API / secrets) | Tenant data leak, account takeover | **Most likely real-world vuln** |
| Guest Linux kernel RCE | Inside that microVM only | Common (kernels get popped) |
| CPU side-channel (Spectre family) | Cross-tenant data leak | Real, mitigated by SMT-off + microcode |
| Firecracker VMM bug | Guest → host escape (rare) | ~1–2/year, low severity historically |
| KVM host kernel bug | Guest → host escape (rare) | ~3–5/year, varied severity |
| Jailer/seccomp misconfig | Reduces post-escape containment | Self-inflicted; design problem |

**Production posture:** assume *every* layer can fail individually, design so no single failure compromises the platform. The customer message is: **"untrusted workloads run in isolated-kernel microVMs; a guest kernel compromise does not reach the host; host escape requires breaking KVM/Firecracker/jailer layers, not just abusing normal Linux syscalls."**

---

## 1. The mental model — exactly what's different

```
========================  CONTAINER  ========================
  [ untrusted process ]
        |   syscalls (open, mmap, ioctl, ...)
        v
  [ host Linux kernel ]                       <-- one kernel
        |
        v
  [ host hardware ]

Attack surface from untrusted code's perspective:
  - Every Linux syscall ever shipped (~400+).
  - Every Linux kernel feature mounted in this namespace.
  - Every shared filesystem path.
  - Privileged-bit toggles in cgroups / namespaces / capabilities.
  - kernel.io_uring, kernel keyrings, eBPF (often blocked but historically leaky).

Single kernel bug = single hop from "user" to "ring 0" on the host.
```

```
========================  FIRECRACKER  ========================
  [ untrusted process ]
        |   syscalls
        v
  [ GUEST Linux kernel ]                       <-- one kernel per VM
        |   privileged ops (msr, cr3, port I/O, virtio IRQs)
        v
  [ KVM + virtualization extensions ]          <-- VT-x / AMD-V hardware boundary
        |   hypercalls + MMIO + virtio
        v
  [ Firecracker VMM (host userspace) ]         <-- the "VMM" — emulates devices
        |   syscalls (heavily seccomp'd)
        v
  [ jailer ]                                   <-- chroot, uid, cgroups, namespaces
        |
        v
  [ HOST Linux kernel ]                        <-- second kernel, far away
        |
        v
  [ host hardware ]

Attack surface from untrusted code's perspective:
  - Every guest Linux syscall (same surface, but it's the GUEST kernel).
  - Compromising the guest kernel = pwn THAT VM.
  - To reach the host kernel, need ALL of:
      a) compromise guest kernel (cheap-ish), AND
      b) break out of KVM via virtualization extensions (rare bug class), OR
      c) break out via Firecracker VMM device emulation (rare bug class), AND
      d) break out of jailer's seccomp + chroot + namespaces (extra layer).
```

The container model has **one** trust boundary; Firecracker has **three** (KVM, VMM, jailer). And the attacker needs to break all three (or bypass them via a less common bug class) to reach the host. **This is why the blast radius is dramatically smaller, even though no single layer is "unhackable."**

The same hardware that gives Firecracker its isolation (VT-x / AMD-V) also runs your laptop's hypervisor, AWS Lambda, AWS Fargate, GCP Cloud Run gen2, Modal (gVisor + KVM hybrid), Fly.io Machines, and Replit Agent infra. **It's the most-tested isolation boundary in production today.**

---

## 2. The five escape classes, ranked

### Class 1 — "We screwed up our own infra" (most likely real vuln)

**What it is:** bugs in DaytoNah's own code or configuration: API authorization broken, our edge proxy leaks tenant data via path traversal, an admin API key checked into a git repo, a snapshot's URL is publicly enumerable, a webhook handler runs untrusted markdown through a vulnerable parser. Or: the in-VM agent has a command-injection flaw and a customer pops it.

**Why it's most likely:** this is what kills startups. Browsing CVE history, the actual breaches at sandbox / container orchestration vendors are almost never "VMM zero-day" — they're IDOR, SSRF, S3 bucket misconfig, secret-in-log, or an unauthenticated debug endpoint.

**Blast radius:** ranges from tenant-data-leak (worst case in v1) to **full platform compromise** if our admin API or KMS is the breach.

**Mitigations baked into the v1 design (per 08 + this file):**
- Default-private public ingress (no incidental URL exposure).
- HMAC-signed shareable tokens with TTL + revocation.
- Constant-time, oracle-free 404s on the proxy.
- API authz tested with property-based tests (cross-tenant access attempts should always 404).
- Secret rotation runbooks; never bake secrets into snapshots (see §6 below).
- mTLS over WireGuard between control-plane and host agents.
- Audit log on every state-mutating operation.
- Bug bounty as soon as v1 is out (see §10).

### Class 2 — Guest Linux kernel RCE/LPE

**What it is:** a customer runs malicious code → exploits a Linux kernel bug *inside their VM* → gains root inside the guest.

**Blast radius:** **inside that one microVM only.** They now own root in their own sandbox. They cannot reach our host, our other tenants, or our control plane from this position alone — they're still inside the VM.

**Why it's not catastrophic:** the customer paid for a sandbox; them having root inside their sandbox is not a security incident in the meaningful sense. It only becomes one if combined with a layer-2 escape (Class 4 or 5).

**Practical implications:**
- The "guest is compromised" state is the *expected default* in our threat model. The base in-VM agent is designed assuming a hostile guest.
- We do not put any reusable secret in the guest. Vsock channel back to the host is schema-validated, whitelisted opcodes only — guest can ask for things, can't issue arbitrary commands.

**Hardening that helps even though we assume compromise:**
- Stripped guest kernel (no debugfs, no kprobes, no perf for non-root in v1) makes pop-then-explore harder.
- Lockdown mode in guest kernel.
- Kernel.unprivileged_userns_clone=0 in guest cuts attack surface for further LPE chains.
- panic_on_warn so kernel-bug attempts manifest as panics that get logged centrally rather than silently corrupting the guest.

### Class 3 — CPU side-channel (Spectre family)

**What it is:** attacker observes timing or shared microarchitectural state (branch predictor, cache, memory bus) to leak data from another process or VM. The Spectre/Meltdown/L1TF/MDS/MMIO/RIDL/Fallout/CrossTalk/RetBleed/Downfall/Inception/SQUIP/PACMAN/ZenBleed/Reptar lineage. New variants land every ~6–12 months.

**Blast radius:** **cross-tenant data leak** — bits per second in the wild, up to MB/s in lab demos. Not RCE, not privilege escalation, but data confidentiality is broken.

**Why this is the *real* multi-tenant-isolation challenge of the 2020s:** unlike software bugs, you can't fully patch this in a kernel update. Microcode helps, but the only complete cross-VM isolation is **disable SMT (hyperthreading)** so a tenant's thread doesn't share an execution unit with another tenant's thread.

**v1 posture (per 08):**
- **SMT off across the entire fleet.** Costs ~30–40% density. This is the biggest single security expense we pay. AWS Lambda (Firecracker), Fly.io, and Google Cloud all do the same for the same reason. Reference: Greg KH's "if your workload is multi-tenant, disable hyperthreading" guidance from 2019, never updated.
- All Spectre v1/v2/v4 mitigations on (kernel default).
- Microcode patched within 72h SLO of release.
- L1d_flush=cond on context switch (Intel L1TF mitigation).
- IBPB on context switch.
- Kernel built with retpolines / IBT for Spectre v2.
- For Zen-family hosts (our EPYC Siena boxes): IBPB, IBRS, STIBP all on as released by AMD.
- For 2025–2026 vintage CPUs: Intel TDX (or AMD SEV-SNP) considered for premium-tier "confidential" sandboxes — encrypts guest memory so even a compromised host can't read it. v2 feature.

**What we cannot prevent:** brand-new microarchitectural bugs published before microcode is out. Best we can do: subscribe to vendor advisories, have a 72h patch SLO, and document the residual risk in our security page.

### Class 4 — Firecracker VMM bug

**What it is:** a bug in Firecracker's userspace VMM code (Rust) — typically in device emulation (virtio-net, virtio-block, virtio-vsock, MMIO handlers). The guest sends a crafted virtio descriptor; the VMM mishandles it; the VMM process is compromised; depending on what the VMM has access to, this becomes a host-side compromise.

**History:** Firecracker has had **a small number of CVEs** since 2019. Per the Firecracker security page and AWS bulletins:
- **CVE-2019-18960** — vsock context (rare, low impact).
- **2024 serial console DoS** — guest could DoS the VMM serial output (DoS, not RCE).
- **CVE-2026-1386** — jailer symlink privilege escalation, fixed in v1.13.2 (host-side, requires existing local foothold, low real-world impact).
- **CVE-2026-5747** — virtio init sequence issue (high CVSS, patched promptly).

This is an order of magnitude fewer CVEs than QEMU has in the same period. Why: Firecracker is **Rust** (no buffer overflows in safe code), has a **deliberately minimal device set** (no PCI, no USB, no graphics, no audio, no SCSI — just virtio-net/block/vsock/balloon), and runs under a **second containment layer** (jailer) by default.

**Blast radius:** if the VMM is popped, the attacker has whatever privileges the Firecracker process has on the host. With jailer (mandatory in our deployment), that's: a chroot'd process, a unique uid:gid, restrictive seccomp filter, locked-down cgroups, mount namespace, network namespace, no ambient capabilities. The attacker needs **another bug** to break the jailer to reach the actual host kernel.

**v1 mitigations:**
- Pin Firecracker v1.14.4+ (latest stable as of plan time, includes all 2024–2026 fixes).
- 7-day patch SLO for Firecracker CVEs.
- Jailer mandatory; we never run Firecracker without it.
- Per-VM uid:gid (from a reserved range), per-VM cgroup, per-VM netns, per-VM mount ns, per-VM chroot.
- Firecracker's default seccomp filter is enabled (tight whitelist of syscalls — open/mmap/futex/etc., ~50 syscalls).

### Class 5 — KVM host kernel bug

**What it is:** the most-studied class of microVM escape. KVM is the kernel module that backs the virtualization. A bug in KVM's MSR handling, EPT setup, MMIO emulation, IRQ injection, etc. could allow a malicious guest to corrupt host kernel memory.

**History:** KVM CVEs are real and recurring. Notable examples:
- **2022 Project Zero KVM AMD case study** — Maddie Stone's team published a guest-to-host KVM escape on AMD systems via SVM nested-page-table handling. Patched, but it's the canonical "yes, KVM CAN be broken" reference.
- **CVE-2024-53135** — Intel Processor Trace, KVM mishandling.
- **CVE-2024-47727** — Intel TDX MMIO handling.
- **CVE-2025-40300 ("VMScape")** — branch-predictor cross-VM leak; mitigation in Linux 6.18+ (we're on that).
- Various 2023–2025 bugs in nested virt (we don't use nested virt) and in vector ISA emulation.

**Severity averages "high but rarely critical."** Most require nontrivial preconditions (specific CPU, specific feature enabled, specific guest behavior). True "any guest can root any host" KVM zero-days are vanishingly rare — probably 0–2 in the past decade.

**Blast radius:** if a KVM escape lands, the attacker has **kernel-mode code execution on the host**. This is full compromise of that host: every microVM on it, every secret in host memory, every persistent volume mounted. The control plane is *probably* still safe (different machine, different network) but data in flight from any VM on that host is forfeit.

**v1 mitigations:**
- **Bare-metal KVM (not nested).** Nested virt has additional KVM CVEs; we avoid the whole class.
- **72h host kernel patch SLO** for KVM CVSS ≥ 7.
- **Kernel lockdown mode** (denies module loading, kexec, etc. — limits post-escape mischief).
- **KSPP-recommended sysctls** (kptr_restrict, dmesg_restrict, perf_event_paranoid=3, unprivileged_userns_clone=0, etc.).
- **No host services exposed to guests other than the necessary virtio device emulation.** vsock is the only host-side communication channel; it's whitelisted-opcode gRPC.
- **AMD SEV-SNP available** on EPYC Siena hosts; v2 premium tier can opt in to encrypted-memory guests, defeating even a successful KVM escape's ability to read guest memory.
- **Per-host quarantine playbook:** any host suspected of KVM-escape is immediately drained, all VMs migrated/snapshotted, host wiped + reimaged before returning to the pool.

---

## 3. The Project Zero KVM case study (worth reading)

In late 2022, Google Project Zero published [a multi-part series](https://googleprojectzero.blogspot.com/) on AMD KVM nested-page-table handling that achieved **guest-to-host code execution on AMD systems** under specific conditions. Highlights:

- Bug class: missing validation of guest-controlled MSRs in SVM (Secure Virtual Machine) handling.
- Required: AMD CPU, specific KVM feature path, guest with kernel control (i.e., guest-root attacker — Class 2 already presumed).
- Outcome: arbitrary kernel-mode write on the host.
- Fixed: Linux mainline + AMD microcode update.
- Time to public disclosure after fix: standard 90-day P0 timeline.

**Lessons for DaytoNah:**

1. **KVM is real software with real bugs.** Treat it as a critical patch target.
2. **The bug required guest-root first.** This is the "two-stage attack" pattern — Class 2 + Class 5 chained. Hardening Class 2 (guest hardening, panic_on_warn, etc.) raises the bar even though we assume compromised guests.
3. **AMD-specific bugs exist.** Our fleet is AMD EPYC (Siena). We are not Intel-immune; we are AMD-exposed for AMD-specific bugs. Patch microcode + kernel within 72h.
4. **Project Zero's responsible disclosure** means the fix usually exists before the bug is public. We must be subscribed to security advisories so we patch on day 0, not day 30.

**Operational takeaway: subscribe to the Linux Kernel CVE-Announce list, the Firecracker security advisories RSS, AWS security bulletins (Firecracker is theirs), and AMD security advisories.** Set up a "drop everything" runbook for KVM critical CVEs.

---

## 4. The jailer is the second containment layer

People underestimate the jailer because it's "just" a process-confinement wrapper. But the jailer is what turns "VMM compromise" from "host-root achievable" into "attacker is in a chroot'd, seccomp'd, cgroup-confined namespace as a non-root user with no ambient capabilities."

**What jailer does (per `jailer` source + Firecracker docs):**

- **chroot:** Firecracker process runs in a fresh chroot directory containing only the kernel image, rootfs, and Unix sockets it needs. Filesystem visibility is `~/path/to/vm-id/...` and that's it.
- **uid/gid drop:** Firecracker runs as a unique unprivileged uid:gid (we allocate from a range reserved for this purpose). No root, no setuid, no group membership of interest.
- **cgroupsv2 enforcement:** cpu, memory, pids, io, cpuset limits per VM. A compromised VMM cannot consume more than its quota.
- **mount namespace:** new namespace with only the chroot mount.
- **network namespace:** new namespace with only the per-VM TAP device. The compromised VMM cannot reach the host's eth0 or other VMs' TAPs.
- **PID namespace:** Firecracker process is PID 1 in its own PID ns. `kill -1` from a compromised VMM only sees other processes in the same VM.
- **seccomp filter:** Firecracker's own seccomp whitelist is enforced (the VMM can only call ~50 syscalls). Even a compromised VMM is constrained to that syscall set.
- **`no_new_privs`:** prctl flag set; even if the VMM tried setuid, it wouldn't gain new privileges.
- **drop capabilities:** all ambient capabilities dropped except what's needed for KVM ioctls.

**This is defense in depth done right.** A VMM compromise (Class 4) from a guest must additionally bypass jailer's chroot, find a syscall to call that escapes the namespace, find a privilege-escalation primitive in the host kernel, AND avoid tripping the cgroup limits. It is not impossible — but it's an order of magnitude more work than "the VMM is popped, game over."

**Concrete v1 jailer config (production):**

```
jailer \
  --id <vm_id> \
  --node 0 \
  --exec-file /usr/bin/firecracker \
  --uid <reserved_per_vm_uid> \
  --gid <reserved_per_vm_gid> \
  --chroot-base-dir /srv/jailer \
  --new-pid-ns \
  --resource-limit no-file=1024 \
  --resource-limit fsize=10737418240 \
  --cgroup cpu.max="100000 100000" \
  --cgroup memory.max=2147483648 \
  --cgroup memory.swap.max=0 \
  --cgroup pids.max=1024 \
  --cgroup io.max="..." \
  -- --api-sock /run/firecracker.sock --seccomp-level 2
```

(`--seccomp-level 2` = strictest — Firecracker's most restrictive whitelist.)

---

## 5. The "production-grade setup" checklist (what we ship)

This is the v1 minimum security posture. Each item has an explicit "why" — do not skip any without consciously accepting the residual risk.

| # | Control | Why |
|---|---|---|
| 1 | Firecracker pinned to v1.14.4+ | Latest stable with all 2024–2026 patches |
| 2 | Jailer mandatory, never bypassed | Second containment layer |
| 3 | Per-VM uid:gid (5000–65000 range, hashed from VM id) | uid collision = same blast radius; reservation prevents that |
| 4 | Per-VM netns with single TAP | Compromised VMM cannot ARP-poison neighbors or reach host eth0 |
| 5 | Per-VM cgroupsv2: cpu, memory, pids, io | Compromised VMM cannot DoS host or noisy-neighbor others |
| 6 | Seccomp level 2 (strictest) | ~50 syscalls only; explicit whitelist |
| 7 | `no_new_privs` set | Defeats setuid/file-cap exploitation post-escape |
| 8 | All ambient capabilities dropped except KVM-needed | Standard Linux LPE primitives unavailable |
| 9 | Host KSPP sysctls applied | kptr_restrict=2, dmesg_restrict=1, perf_event_paranoid=3, unprivileged_userns_clone=0, kernel.kexec_load_disabled=1 |
| 10 | Kernel lockdown mode = "confidentiality" | Module loading, kexec, /dev/mem all blocked |
| 11 | Kernel modules signed; module loading disabled in lockdown | Defeats kernel-rootkit-via-module-loading post-escape |
| 12 | SMT off | Mitigates cross-VM CPU side-channels |
| 13 | All Spectre/Meltdown/L1TF/MDS mitigations on | Default Linux kernel posture |
| 14 | Microcode updated within 72h of vendor release | CPU bugs land; can't lag |
| 15 | Bare-metal KVM, no nested virt | Nested virt has its own CVEs we'd be exposed to |
| 16 | Stripped vmlinux: no modules, no debugfs, no perf for non-root | Smaller guest attack surface |
| 17 | Guest panic_on_warn=1, panic_on_oops=1 | Kernel-bug exploitation manifests as panic + restart |
| 18 | No host filesystems shared into guest | virtio-fs not used (Firecracker doesn't support it anyway); no shared writable paths |
| 19 | No host Docker socket mounted | Obvious, but stated for the record |
| 20 | Per-tenant network policy (nftables on host) | RFC1918, link-local 169.254/16 (IMDS), fd00::/8, our own VPC ranges all blocked egress |
| 21 | Outbound port 25 blocked | Anti-spam abuse hygiene |
| 22 | Per-tenant egress rate limit (Firecracker token bucket + tc HTB) | Defeats abuse + DDoS reflector use |
| 23 | vsock = only host control channel; whitelisted opcodes; schema validated | Defeats "attacker uses vsock to send rogue commands to host agent" |
| 24 | In-VM agent holds zero reusable secrets | If the guest is compromised (Class 2), no spillover |
| 25 | mTLS over WireGuard between control plane and host agents | Defeats "attacker on the WireGuard mesh sniffs/forges control msgs" |
| 26 | API key prefixes for fast revocation; TTL on session JWTs | Defeats "leaked key persists forever" |
| 27 | Audit log on every state-mutating operation | Forensics + tenant transparency |
| 28 | LUKS at the disk level on host NVMe | Defeats stolen-disk physical-access attack (low likelihood, easy mitigation) |
| 29 | Snapshot encryption in transit (TLS to object storage) | Defeats MITM during snapshot upload/download |
| 30 | Snapshot integrity (BLAKE3 hash + signed manifest) | Defeats snapshot tampering at rest (see §6) |
| 31 | Default-private public ingress; HMAC tokens for shareable links | Defeats incidental URL exposure |
| 32 | Constant-time, oracle-free 404s on edge proxy | Defeats sandbox-id enumeration |
| 33 | Per-IP/per-token rate limit at edge | Defeats brute-force on shareable tokens |
| 34 | Cloudflare DNS-only fronting | Provides DDoS scrubbing without TLS termination |
| 35 | Bug bounty live at v1 launch | Pay smart attackers to find bugs first |

That's 35 controls. They're cheap to apply and they're cumulative. Skipping any of them shifts blast radius without much cost savings.

---

## 6. Snapshot/restore-specific security threats

This is a class of threats unique to a sandbox cloud and not covered well elsewhere. The "memfile + vmstate + disk snapshot" artifact is essentially a **frozen kernel + frozen process state + frozen secrets**. Mishandling it is a real risk.

### Threat 6.1 — Secrets baked into snapshots

**What it is:** the customer set an `OPENAI_API_KEY=...` env var in their sandbox, then snapshot. Now the API key is in the memfile, the disk state, possibly multiple files. If the snapshot leaks, the secret leaks.

**Mitigation:**
- **Customer-side guidance:** secrets should be injected at runtime via `dnah env set`, which we never persist into snapshots.
- **Snapshot scrub option:** `dnah snapshot create --scrub-secrets` — runs `gitleaks`-style regex over snapshot disk before storing. Best effort, not perfect.
- **Encryption at rest** (Scaleway Object Storage SSE-S3) means a compromised storage backend doesn't leak snapshots in the clear.
- **Tenant-scoped IAM** on snapshot bucket prefixes (per 06c) — only the owning tenant's API key can pull their snapshots.

### Threat 6.2 — Memfile poisoning across tenants (CAS dedup attack)

**What it is:** our page-CAS dedupes pages across sandboxes from the same template. A malicious tenant could craft a sandbox that produces specific page contents matching a hash they control, hoping to "inject" pages into another tenant's resume path.

**Why this is hard for an attacker:** our CAS is **content-addressed** — the hash of the page is the address. To inject a page that another tenant will load, the attacker would need to (a) predict a hash that the victim's manifest already references, AND (b) create a page with content whose hash matches that. BLAKE3 is a 256-bit cryptographic hash. Finding a collision is computationally infeasible.

**But:** if our CAS implementation has a bug — e.g., trusts a chunk's content without rehashing it on read — an attacker who has uploaded chunks could substitute contents. The mitigation is: **always rehash on read**, never trust the storage backend to have integrity. Cheap (BLAKE3 is fast), eliminates the class.

### Threat 6.3 — Snapshot replay across tenants

**What it is:** attacker steals a snapshot ID from another tenant, calls `POST /v1/sandboxes/restore` with it, gets a copy of the victim's state.

**Mitigation:** snapshot IDs are tenant-scoped in Postgres. The API enforces "your tenant owns this snapshot ID" before permitting restore. The Object Storage IAM policy backs this up at the bytes layer.

### Threat 6.4 — Network identity reuse on clone/restore

**What it is:** restoring a snapshot brings back the VM's network identity (MAC, IP, sometimes session tokens). If the original VM was on a different host with a different network context, restoring it elsewhere could create address conflicts or leak the previous network state.

**Mitigation:** on restore, we **always reassign:**
- Fresh MAC (deterministically derived from new VM id).
- Fresh internal IPv4 + IPv6 (per-host allocation).
- Fresh in-VM agent UUID.
- Fresh vsock CID.

The original snapshot's network identity is overwritten in the vmstate file before resume.

### Threat 6.5 — Snapshot tampering at rest

**What it is:** an attacker with object-storage write access modifies a snapshot blob to insert malicious content (e.g., a Trojaned binary into the disk overlay). Next time the victim restores, they're running attacker's code.

**Mitigation:**
- Every snapshot manifest signed with a key held by the control plane (Ed25519).
- Restore path verifies signature before mounting.
- Tampered manifest = restore fails + alert.
- Tampered chunk (without manifest tamper) = BLAKE3 mismatch on rehash + alert.

This is layered defense; the attacker would need to compromise object storage AND the signing key to succeed.

---

## 7. Side-channels deeper dive (Spectre family)

The Spectre family is the only class of attack where **patching alone is insufficient** for full mitigation in a multi-tenant cloud. Here's the v1 posture in detail.

### What we mitigate via configuration

- **Spectre v1 (bounds-check bypass):** kernel built with `__user`-pointer barriers, lfence patterns, etc. Fully mitigated by upstream kernel.
- **Spectre v2 (branch target injection):** retpolines, IBRS, IBPB, STIBP. Linux defaults are fine; we leave as-is.
- **Spectre v4 (speculative store bypass):** SSBD on by default for processes that ask; some workloads request it via prctl.
- **Meltdown:** KPTI, default-on. Mitigates user-to-kernel; doesn't matter for our cross-VM threat model directly but stays on.
- **L1TF:** L1d_flush=cond. Critical for cross-VM safety on Intel pre-Cascade Lake; less relevant for our AMD EPYC fleet but stays on.
- **MDS / TAA:** mds=full + tsx_async_abort=full. AMD-immune for the most part; on for any Intel hosts we add later.
- **MMIO Stale Data:** mmio_stale_data=full,nosmt. AMD-immune; on for Intel.
- **RetBleed:** kernel default mitigations (retpoline + IBPB).
- **VMScape (CVE-2025-40300):** Linux 6.18+ has the mitigation. We're on 6.18+.
- **ZenBleed (Zen 2-only):** AMD microcode + chicken-bit workaround. EPYC Siena (Zen 4) is unaffected; Zen 2 hosts (we have none) would need the patch.
- **Inception (Zen 3/4):** AMD microcode update. Patched on EPYC Siena.

### What we mitigate via SMT-off

- **Same-core cross-thread leakage** from any of the above — the only complete mitigation is to never schedule two tenants' threads on the same physical core. This is what disabling SMT achieves.

### What we cannot mitigate

- **Brand-new microarchitectural CVEs published before microcode is out.** We accept this residual risk and document it.
- **Cross-core / cross-socket leakage via shared resources** (LLC, memory bus). These are far slower (kbps, not Mbps), much less practical, but exist. Mitigations like cache partitioning (CAT on Intel, equivalent on AMD) are v2 considerations.

### Premium-tier "confidential" sandboxes (v2)

Our EPYC Siena hosts support **AMD SEV-SNP** (Secure Encrypted Virtualization with Secure Nested Paging). This encrypts guest memory with a key the host doesn't have, and provides remote attestation. Even a compromised host (KVM escape) cannot read guest memory.

**SEV-SNP trade-offs:**
- Slight perf overhead (~3–5%).
- Smaller guest memory ceiling.
- Limits some virtio device features.
- Requires a SEV-aware in-VM agent.

**v2 product feature:** "Confidential Sandbox" tier — opt-in, premium-priced, uses SEV-SNP. For customers handling regulated data who want host-blind isolation.

---

## 8. The honest customer message

Here's what we tell prospective customers, in their words, when they ask "is it secure?":

> **Untrusted workloads on DaytoNah run inside isolated-kernel microVMs (Firecracker) on dedicated hardware (Scaleway bare metal, AMD EPYC Siena). Your sandbox is not sharing a kernel with other tenants — each sandbox runs its own Linux kernel with only KVM and Firecracker between you and the host. We disable hyperthreading on every host, so your workload doesn't share a CPU thread with another tenant's workload. We patch the host kernel, microcode, and Firecracker within 72 hours of vendor advisories, and we run a bug bounty for both ourselves and our upstream dependencies.
>
> What we don't claim: that this is impossible to break. KVM, Linux, and Firecracker are software, and every layer can have a bug. What we do claim: that compared to container-based sandboxing (where an untrusted process is one Linux syscall bug away from your data), the blast radius is dramatically smaller, and a host compromise requires breaking multiple independent trust boundaries.
>
> For workloads where this is still not enough — regulated data, classified IP, customer-isolated multi-tenancy at the application layer — our **Confidential Sandbox tier** uses AMD SEV-SNP to encrypt guest memory with a key the host doesn't possess, providing isolation against even a compromised hypervisor."

This is honest and it sells. Half the AI-agent-builder market has been waiting for someone to actually explain this clearly.

---

## 9. The defense-in-depth picture, illustrated

```
                            DaytoNah Layered Defense
                            =========================

[ malicious code in a tenant's sandbox ]
                |
                | needs to break:
                v
+-----------------------------------------------------+
|  Layer A: GUEST kernel hardening                    |
|  - stripped vmlinux                                  |
|  - lockdown mode                                    |
|  - KSPP sysctls in guest                            |
|  - panic_on_oops / panic_on_warn                     |
+-----------------------------------------------------+
                |
                | even if guest is rooted (likely),
                | attacker is still inside the VM.
                |
                | to reach host, must additionally break:
                v
+-----------------------------------------------------+
|  Layer B: KVM virtualization boundary               |
|  - hardware (VT-x / AMD-V) enforcement              |
|  - host kernel patched within 72h of CVEs            |
|  - bare-metal (no nested virt)                      |
|  - SEV-SNP available for confidential tier          |
+-----------------------------------------------------+
                |
                | OR break:
                v
+-----------------------------------------------------+
|  Layer C: Firecracker VMM                           |
|  - Rust-implemented VMM (memory-safe)               |
|  - minimal device emulation (virtio-only)            |
|  - seccomp level 2 (~50 syscalls allowed)            |
|  - patched within 7d of CVEs                        |
+-----------------------------------------------------+
                |
                | even if VMM is popped, must break:
                v
+-----------------------------------------------------+
|  Layer D: jailer containment                        |
|  - chroot                                           |
|  - per-VM uid:gid                                    |
|  - cgroupsv2 limits                                 |
|  - mount/network/PID namespaces                     |
|  - dropped capabilities                             |
|  - no_new_privs                                     |
+-----------------------------------------------------+
                |
                | only now does host kernel become reachable.
                | even then, must break:
                v
+-----------------------------------------------------+
|  Layer E: HOST kernel hardening                     |
|  - lockdown mode = confidentiality                  |
|  - KSPP sysctls                                     |
|  - module signing + lockdown disables loading       |
|  - KASLR + KPTI                                     |
|  - all Spectre family mitigations enabled           |
|  - SMT off                                          |
+-----------------------------------------------------+
                |
                | host now compromised. Compromise extends to:
                v
+-----------------------------------------------------+
|  Layer F: HOST blast radius                         |
|  - host runs only Firecracker + agent + WireGuard   |
|  - other tenants on same host: still in their VMs   |
|     (compromised host can read their memfiles, but  |
|      attacker must persistently compromise host)    |
|  - LUKS at disk level: stolen-disk-only doesn't leak |
|  - secrets fetched per-call from KMS, not in memory |
|     (mitigates persistence of compromise)            |
|  - per-host quarantine playbook on suspected escape |
+-----------------------------------------------------+
                |
                | to escalate beyond host, must break:
                v
+-----------------------------------------------------+
|  Layer G: control plane                             |
|  - separate machines, separate network              |
|  - mTLS over WireGuard                              |
|  - host agents have scoped credentials only          |
|  - Postgres + admin services not reachable from host |
+-----------------------------------------------------+
                |
                | full platform compromise requires breaking
                | EVERY layer above. Each layer is independent.
```

This is what defense in depth means. The total compromise surface is the **product** of the layer probabilities, not the sum. If each layer has a (very generous) 1% chance of an exploitable bug at any given time, total compromise probability is 10⁻¹⁴.

---

## 10. Operational posture (what we DO, week 1 onward)

| Operational item | Cadence |
|---|---|
| Subscribe to: Linux kernel CVE-Announce, AWS security bulletins (Firecracker is theirs), AMD security advisories, KVM-list | Day 1 |
| Auto-rebuild + redeploy host image on Firecracker upstream release | Continuous (CI on upstream) |
| Apply host kernel + microcode within 72h of vendor advisory for CVSS ≥ 7 | SLO |
| Apply Firecracker patches within 7 days of CVE disclosure | SLO |
| Run `lynis` + KSPP-checker on every host nightly; alert on regression | Nightly |
| Re-image any host suspected of compromise, before re-pooling | On incident |
| Test the IR runbook (host quarantine drill) | Quarterly |
| Pen test by external firm | Pre-launch + annually |
| Bug bounty open scope | Day 1 of v1 launch — start at $500/critical, scale to $10k/critical with maturity |
| Internal red team exercise | Quarterly |
| Audit log review for anomalous admin actions | Weekly |
| Customer-visible security page at `daytonah.com/security` | Day 1 |
| SOC2 Type 1 prep | Month 4 (after stable v1) |

---

## 11. The realistic v1 risks (ranked by likelihood × impact)

1. **Our own infra bug** — IDOR, leaked admin key, public-by-default snapshot URL. Highest likelihood. Mitigation: testing, code review, default-private posture, scoped IAM, audit log.
2. **Tenant abuse** — cryptominer, spam, illegal content. Real and recurring on every cloud. Mitigation: anomaly detection, abuse@ inbox, ToS termination, port 25 block, rate limits.
3. **CPU side-channel** — published microcode CVE we haven't patched within 72h. Mitigation: 72h SLO, alerting on advisories.
4. **Firecracker DoS via virtio quirks** — guest crashes the VMM. Impact: that VM dies, others continue. Mitigation: Firecracker supervisor restarts; documented as expected operational behavior.
5. **Scaleway provider compromise** — Scaleway's own infra leaks. Mitigation: encrypt at rest (LUKS + SSE), encrypt in transit (TLS), keys in our KMS not theirs, periodic test of "rebuild from B2 mirror" runbook.
6. **KVM escape** — low probability, catastrophic if it lands. Mitigation: 72h patch SLO; per-host quarantine on suspicion; SEV-SNP option for premium tier.
7. **Insider threat** — DaytoNah engineer compromise / rogue. Mitigation: bastion + audit, JIT access via Teleport, hardware-token MFA on admin, least-privilege defaults.

Notice that "KVM escape" is #6, not #1. The likely failures are the boring ones, not the exotic ones. **Spend your security budget proportionally.**

---

## 12. The bottom line

**Firecracker is not unhackable. But the blast radius story is dramatically better than containers, and that's what matters for a multi-tenant sandbox cloud.**

The realistic risks are (in order):
1. Our own code.
2. Customer abuse.
3. Side-channels (mitigated by SMT off + microcode).
4. Then the exotic VMM/KVM bugs.

The defense is layered — guest hardening, KVM, Firecracker VMM, jailer, host hardening, network isolation, control-plane separation, audit. Each layer is cheap to apply and they're cumulative.

The customer message is honest: "we don't claim impossible-to-break; we claim categorically smaller blast radius than containers, and we patch every layer aggressively."

This story is sellable. It is also true.

---

## 13. Action items (what this changes in the v1 build plan)

- **Day 1 already includes:** SMT off, KSPP sysctls, lockdown mode, kernel + microcode latest, Firecracker v1.14.4+, jailer mandatory. ✓
- **Add to Day 4 (networking):** explicit nftables egress rules denying 169.254.169.254 (cloud IMDS) — even though we don't run an IMDS, defense in depth.
- **Add to Day 5 (snapshots):** Ed25519 signing of snapshot manifests; restore path verifies signature.
- **Add to Day 6 (control plane):** snapshot scrub option `--scrub-secrets`.
- **Add to Day 7 (verification):** include security tests in `verify.sh`: cross-tenant API access attempts (should 404), invalid snapshot manifest (should reject), expired HMAC token (should 403), constant-time 404 timing test on edge proxy.
- **Pre-launch (week 2):** open bug bounty, pen-test engagement, security page at `daytonah.com/security`.
- **Month 1 post-launch:** subscribe + tune all CVE feeds; first patch-SLO drill (pretend a critical KVM CVE landed; measure end-to-end response time).

---

## 14. Sources & further reading

- Firecracker security overview (firecracker-microvm/firecracker/security)
- Firecracker prod-host-setup (firecracker-microvm/firecracker docs)
- AWS Firecracker NSDI'20 paper (Agache et al.) — original isolation rationale
- Project Zero KVM AMD case study (2022) — guest-to-host SVM bug
- Greg KH on disabling hyperthreading (2019, still authoritative)
- Linux Kernel Self-Protection Project (KSPP) recommended settings
- kernel_lockdown(7) man page
- Intel + AMD transient-execution attacks documentation
- Spectre/Meltdown academic literature (2018+)
- Sysdig runc CVE coverage (2025 trio)
- emirb's "State of MicroVM Isolation in 2026"
- Fly.io's architecture page (production reference)
- AWS IMDS defense-in-depth guidance (SSRF blocking patterns)

(Cross-references to research files: 01 §7 on Firecracker CVEs; 08 entire file on broader threat model; 02 on Scaleway hardware properties; 06d on memfile CAS rehash invariant.)
