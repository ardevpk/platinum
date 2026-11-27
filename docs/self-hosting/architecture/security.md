---
icon: ShieldCheck
title: Security model
description: What Platinum trusts, where the isolation boundaries sit, and how credentials stay out of sandboxes.
---

Platinum treats code inside a sandbox as hostile. The hypervisor is the main boundary, and the host adds network, process and credential controls around it. The full threat model, including known gaps, is in `SECURITY.md` at the repository root.

## Know who is trusted

| Party | Trust |
|---|---|
| Host kernel and KVM | Trusted. You run the machine. |
| Control plane and host agent | Trusted. Root-equivalent. |
| Edge proxy | Trusted, with minimal privilege. |
| API callers | Untrusted. They can do anything inside their own organization. |
| Code inside a sandbox | Hostile. |

| Boundary | What must hold |
|---|---|
| Sandbox to host | Code in a sandbox cannot reach the host or another sandbox. |
| Tenant to tenant | One organization cannot see or affect another's sandboxes, files, secrets or traffic. |
| Public to sandbox | A preview URL reaches only the port it was signed for. |

## Isolate with the hypervisor

- **One VM per sandbox.** Each sandbox runs its own kernel in its own `cloud-hypervisor` process on KVM.
- **Seccomp.** Every launch, restores included, passes `--seccomp true`.
- **Unprivileged VMM.** The installer runs Cloud Hypervisor as the `platinum-vmm` user (`PT_CH_UID`) with every capability dropped (`PT_CH_PRIVDROP=1`). That user cannot read `/etc/platinum/host.env`.
- **Per-VM uid.** `PT_CH_UID_PER_VM=1` gives each VM launch its own uid, so one escaped VMM cannot open another sandbox's files.
- **Resource limits.** Each VM runs in its own systemd scope under `pt-vms.slice`, with memory, CPU and task limits. The slice caps all VMs at 90% of host memory.
- **No TCP control path.** The in-VM agent listens only on vsock. The control plane reaches it through the host's `:18048` proxy. See [Networking](networking.md#reach-the-guest-for-exec-and-files).

Network isolation is in [Networking](networking.md#keep-sandboxes-apart).

## Harden the host

The installer applies these.

- **Kernel command line.** `nosmt` and `lockdown=integrity`.
- **Sysctls.** `/etc/sysctl.d/99-platinum-kspp.conf`, including `kernel.kptr_restrict=2`, `kernel.unprivileged_bpf_disabled=1` and `kernel.yama.ptrace_scope=2`. It also sets `vm.unprivileged_userfaultfd=1`, which on-demand memory restore needs.
- **No core dumps or swap for the host agent.** Its unit sets `LimitCORE=0` and `MemorySwapMax=0`.

## Authenticate callers and hosts

| Credential | Power |
|---|---|
| API key (`pt_live_…`) | Its scopes, inside one organization. Stored as a SHA-256 hash. |
| Session | The user's role in the active organization. |
| `ADMIN_TOKEN` | Super-admin across all organizations. |
| Bootstrap token (`htok_…`) | Registers one host. |
| Host API key | Only the routes on the host allowlist. A new route is closed to hosts until it is added. |

With `PT_PRODUCTION=1`, the control plane refuses a development `ADMIN_TOKEN`, and the edge proxy refuses a development `EDGE_HMAC_SECRET`.

## Keep secrets out of the guest

An organization secret is never placed inside the sandbox, as an environment variable, placeholder or file.

- **In use.** The host's egress proxy writes the value into an allowlisted request header, on outbound HTTPS to an allowlisted hostname. It terminates TLS only for that destination.
- **Allowlist.** Hostnames are exact. Wildcards are refused.
- **At rest.** AES-256-GCM under a keyring (`PT_SECRETS_ACTIVE_KID`, `PT_SECRETS_KEY_<KID>`).
- **To the host.** Each delivery is sealed to one host's X25519 key with HKDF-SHA256 and AES-256-GCM.
- **On the host.** Values live in locked memory excluded from core dumps.

## Sign what crosses a boundary

| Artifact | Signed with |
|---|---|
| Preview token | HMAC-SHA256, `EDGE_HMAC_SECRET` |
| Route hint to the edge proxy | HMAC-SHA256, `EDGE_HINT_SECRET` |
| Snapshot | Ed25519, `PT_SIG_PRIVATE_KEY` |

## Know the guarantees

- Nothing on the bridge or the internet can reach the in-VM agent.
- A host's API key reaches only the host routes. But every host holds its database URL, bucket credentials and `EDGE_HMAC_SECRET`, so treat a compromised host as a compromised deployment.
- Guests cannot reach metadata endpoints unless you set `PT_EGRESS_GUARD_MODE=counter`.
- Guests cannot open outbound port 25 unless you set `PT_GUEST_SMTP=allow`. See [Networking](networking.md#refuse-outbound-mail-relay).

See also: [Networking](networking.md) · [Components](components.md)
