# SECURITY.md — Platinum threat model + posture

This is the v1 threat model. Plain language, no checklist theater. Each section says *what we're worried about*, *what we do about it*, and *what we don't do yet*.

## Trust boundaries

```
┌────────────────────────────────────────────────────────────────┐
│                  Internet                                       │
│                  ↑ ↓                                            │
│      ┌──────────────────────────┐                              │
│      │ Edge proxy (Bun) :80     │  HMAC tokens, default-private │
│      └──────────┬───────────────┘                              │
│                 │                                               │
│      ┌──────────▼───────────────┐                              │
│      │ Control plane (Bun) :3000│  Bearer tokens, org scoping   │
│      └──────────┬───────────────┘                              │
│                 │                                               │
│ ┌───────────────▼─────────────┐                                │
│ │ Postgres + host_commands    │                                │
│ └───────────────┬─────────────┘                                │
│                 │                                               │
│ ┌───────────────▼─────────────┐                                │
│ │ Host agent (Go), root       │  spawns CH, manages TAPs       │
│ └───────────────┬─────────────┘                                │
│                 │                                               │
│ ┌───────────────▼─────────────────────────────────────────┐   │
│ │ Cloud Hypervisor microVM (one per sandbox)              │   │
│ │  - control RPC: AF_VSOCK :18047 only (NO TCP listener)  │   │
│ │    host dials CH's vsock unix socket with CONNECT 18047 │   │
│ │  - sshd on :22 (for users who exposed SSH explicitly)   │   │
│ │  - user code in :anywhere                                │   │
│ └─────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────┘
```

Trust levels (highest to lowest):
1. **Host kernel + KVM**: trusted (we control the bare metal).
2. **Control plane + host agent**: trusted (we run them, root-equivalent).
3. **Edge proxy**: trusted but minimal-privilege (only DB-read, no shell).
4. **Per-org user (API caller)**: untrusted; can do anything within their org's sandboxes.
5. **Code running inside a sandbox**: hostile (could be LLM-generated).

## What we defend against

### 1. Sandbox escape (guest → host)

**Threat**: malicious code inside a sandbox tries to break out and access the host or other tenants' sandboxes.

**Posture**:
- **KVM hardware isolation**. Each sandbox is a microVM with its own kernel — not a Docker namespace. The standard KVM threat model applies (CVE-history is real but bounded). Far stronger than shared-kernel containers.
- CH runs with `--seccomp true`. Subset of allowed syscalls.
- Host kernel: **lockdown=integrity**, **SMT off** (no hyperthread side channels), **KSPP sysctls**.
- Host agent runs as root (needed for `ip tuntap`) but the per-VM CH process inherits no special ambient capabilities beyond what CH needs.

**Gaps**:
- We don't run CH itself in a netns/cgroup hardening jail (it could be sandboxed further).
- No SEV-SNP / Intel TDX yet (CH supports Intel TDX; we haven't enabled it).

### 2. Cross-tenant traffic on the bridge

**Threat**: org A's sandbox sends packets to org B's sandbox over the pt-br0 bridge.

**Posture**:
- nftables filter rule **drops bridge↔bridge forward** (sandbox-to-sandbox traffic blocked at L3 by the host).
- Outbound NAT only via the host's `eth0` so each sandbox is masquerade'd to the host's public IP.
- Each sandbox gets its own /16 IP — no L2 spoofing path because the bridge MAC table fixes MAC↔TAP binding.

**Gaps**:
- No per-sandbox egress firewall (could SSH out to attack a third party). Would need to add nftables rules per tenant or eBPF policy à la Cube's CubeVS.
- No rate limiting on outbound bandwidth per sandbox.

### 3. Public exposure leakage

**Threat**: a user-exposed port leaks credentials or sensitive data to anyone who guesses the URL.

**Posture**:
- **Default-private**: every `expose` returns an HMAC-signed token (`?t=...`). Edge proxy rejects requests without a valid token with a 404.
- HMAC tokens scope: `(sandbox_id, port, expiry)`. Rotating the secret invalidates everything.
- nip.io URLs are predictable (port + sandbox_id). Token is the only secret.
- WebSocket upgrade goes through the same auth path.

**Gaps**:
- No automatic revocation list — token expiry is the only revocation mechanism.
- Tokens currently have a long default TTL (1 day). Should be a per-org policy.
- No TLS yet (edge proxy is HTTP only). Need a Caddy/nginx fronting layer with Let's Encrypt for production.

### 4. SSH compromise

**Threat**: stolen ssh key gives an attacker shell inside a sandbox.

**Posture**:
- Keys injected at create time via `ssh_keys[]`; rotated via POST /:id/ssh-keys.
- sshd is only reachable on a sandbox once the user explicitly exposes :22 (the guest sits behind the bridge-isolated, outbound-NAT-only `pt-br0`).

**Gaps**:
- sshd hardening (disable password auth, key-only, root-with-key-only, host keys baked at build time) is **not enforced by the repo's image build** — the guest's sshd posture is whatever the base template image ships. Harden it in your own template build.
- We don't enforce a minimum key strength.
- No 2FA / U2F.
- No SSH session audit (who logged in when).

### 5. Control-plane compromise

**Threat**: someone steals the admin token.

**Posture**:
- API keys hashed in DB (`api_keys.token_hash` is sha256, raw token never stored).
- All write paths audit to `audit_events`, now with actor attribution
  (`actor_user_id`/`actor_type`), outcome (`status`) and client `source`; a
  safety-net middleware logs any mutating `/v1/*` request whose handler forgot
  to audit, and better-auth sign-in/impersonation events are captured too.
  Org-scoped rows are retained `PT_AUDIT_RETENTION_DAYS` (default 90); org-less
  platform forensics rows (admin access, config changes, admin-token use) are
  kept indefinitely. Org owners/admins can read their org's trail at
  `GET /v1/audit` (+ the dashboard Audit tab).
- HMAC secret for edge-proxy tokens is separate from admin auth.

**Posture (cont)**:
- ADMIN_TOKEN/EDGE_HMAC_SECRET defaults are dev-only — the control plane refuses to start with the default value when `PT_PRODUCTION=1` is set.
- In-VM agent listens on AF_VSOCK only (no TCP on the bridge), so a compromised peer on `pt-br0` cannot reach `/exec` `/files` `/run-code` directly.

**Gaps**:
- No mTLS between host-agent and control-plane (they're on the same box for now).
- No audit log immutability (it's just a Postgres table — admin can DELETE rows).

### 6. Resource exhaustion (one tenant DoS's the rest)

**Threat**: org A creates 10000 sandboxes, fills the host, blocks org B.

**Posture**:
- Scheduler tracks `cpu_allocated`, `ram_allocated_mb`, `disk_allocated_gb` per host. Returns 503 `no capacity` when exhausted.
- Admission control at the API edge (see OPS.md → Admission control): a pre-auth token bucket ahead of every route, per-org write buckets, a per-org/per-IP spawn bucket, and concurrency lanes on the auth path that shed as `503` rather than queueing on the DB pool. The control loops (reconciler, leader lease, host probe) hold a reserved connection pool, so request volume cannot delay heartbeat processing into marking hosts `lost`.
- KSM dedupes pages, so memory is somewhat fungible across templates.
- Reconciler frees zombie sandboxes within 5 minutes.

**Gaps**:
- **No per-org quota** (see GAPS.md N6). Today an org can in principle eat the whole host.
- The per-IP request buckets are a courtesy limiter, not a DoS control: behind our own reverse proxy the forwarded chain is client-suppliable, so an attacker can rotate the bucket key. The auth concurrency lanes and the reserved control-loop DB pool are what actually hold. Limits are also per-process, so a multi-CP deployment is N times looser.
- No bandwidth/disk-IO quota inside the sandbox.

### 7. Image supply chain

**Threat**: malicious base template (e.g., poisoned Docker image used for `template-from-docker.sh`).

**Posture**:
- Templates are explicitly built by a host operator with the Docker image they specify. Not user-uploadable.
- Built images live on the host disk under `/var/platinum/data/templates/<name>/` with restrictive perms.

**Gaps**:
- No image signature verification (cosign/sigstore).
- No content addressing (see GAPS.md N5).
- Users can't verify which template version their sandbox was built from.

## Cryptographic primitives in use

| Where | Primitive | Purpose |
|---|---|---|
| Edge HMAC tokens | HMAC-SHA-256 | Per-port URL signing |
| API keys | sha256 | Token-at-rest hashing |
| Snapshot manifests | Ed25519 | Signs the (sandbox, template, …) tuple; `/restore` rejects unsigned/invalid in prod |
| sshd inside VM | RSA-2048 / Ed25519 / ECDSA | Host keys + user keys |
| TLS to public users | none yet | TODO: Let's Encrypt + Caddy in front |

## Reporting

Open a security issue at `kortix/platinum` with the prefix `SECURITY:`. We'll respond within 48 h.
