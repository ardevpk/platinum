# Gap analysis — DaytoNah vs Daytona vs E2B (last updated 2026-05-12)

Punch list for catching up to Daytona and E2B. Status is recomputed every
session; the green/red below reflect what is *deployed and verified by an
E2E run* on the live cluster, not just merged code.

Verifiers live in `verify/` and run end-to-end against `http://51.159.202.231:3000`:
- `p0-features-e2e.sh`  — 16 P0 cases (sandbox lifecycle, run-code, metrics, sessions, fs, webhooks, templates from image)
- `p1-features-e2e.sh`  — 10 P1 wave-1 cases (llms.txt, OpenAPI, MCP server, auto-resume)
- `p1-wave2-e2e.sh`     —  6 P1 wave-2 cases (declarative Template SDK + ready_cmd + agent skill)
- `p1-wave3-e2e.sh`     —  8 P1 wave-3 cases (revocable preview tokens + /files/watch SSE)

Current cumulative score: **40 / 40 green**.

## Already match or beat

- microVM isolation (Firecracker-class via Cloud Hypervisor)
- snapshot / restore / clone
- **`/fork` as one-shot snapshot+clone** (66 ms total) — Daytona ships this as experimental; E2B requires two API calls
- archive / cold storage tier
- pause/resume aliases (E2B SDK drop-in)
- per-sandbox HMAC-signed port URLs **with explicit revoke endpoint** (wave 3)
- per-sandbox nftables egress policy (E2B has stricter SNI-aware; we have port + CIDR)
- content-hash template versioning
- floating-tag rejection on template register **and** on `from-spec` base_image
- auto-stop / auto-archive / auto-delete (matches Daytona's three-tier model)
- env vars on create
- per-sandbox language default for `/run-code`
- 50-concurrent boot perf above Cube's published numbers
- mini admin panel with real lifecycle controls

## P0 — shipped

| # | Feature | Verifier | Status |
|---|---|---|---|
| 1 | Templates from Docker image at API level | `p0-features-e2e.sh` step 8 | ✓ |
| 2 | Code interpreter contexts (stateful kernels) | — | **deferred** (needs persistent kernel inside guest, ~1 day's work) |
| 3 | Process sessions (persistent shells with cwd) | `p0-features-e2e.sh` step 4 | ✓ |
| 4 | Watch / inotify on filesystem | `p1-wave3-e2e.sh` step 2 | ✓ (polling-based SSE; real inotify would need invm-agent rebuild) |
| 5 | Find / grep / replace across files | `p0-features-e2e.sh` step 5 | ✓ |
| 6 | Git operations (clone, status, log) | `p0-features-e2e.sh` step 6 | ✓ (verifier skips when guest lacks `git`; endpoints exist) |
| 7 | Preview URLs with signed + revocable tokens | `p1-wave3-e2e.sh` step 1 | ✓ |

## P1 — shipped

| # | Feature | Verifier | Status |
|---|---|---|---|
| 8 | Lifecycle webhooks (HMAC-signed) | `p0-features-e2e.sh` step 7 | ✓ |
| 9 | Sandbox metrics endpoint (mem/cpu/disk) | `p0-features-e2e.sh` step 3 | ✓ |
| 10 | Declarative Template builder SDK | `p1-wave2-e2e.sh` | ✓ |
| 11 | Ready-cmd / start-cmd baked into template | `p1-wave2-e2e.sh` | ✓ |
| 12 | MCP server (stdio JSON-RPC) | `p1-features-e2e.sh` step 3 | ✓ |
| 13 | Auto-resume on inbound HTTP | `p1-features-e2e.sh` step 4 | ✓ |
| 14 | Volume subpath + cross-sandbox sharing | — | **deferred** (multi-attach requires schema + host-agent + dnah-init changes) |

## P2 — shipped

| # | Feature | Verifier | Status |
|---|---|---|---|
| 15 | `llms.txt` + `llms-full.txt` | `p1-features-e2e.sh` step 1 | ✓ |
| 16 | Agent skill drop-in (`skills/dnah/SKILL.md`) | `p1-wave2-e2e.sh` | ✓ |
| 17 | OpenAPI 3.1 spec at `/openapi.json` | `p1-features-e2e.sh` step 2 | ✓ (51 paths) |
| 18 | Dashboard polish: fork tree, build-logs viewer | — | **partial** (admin panel has rows; tree view not yet) |

## What's left

Three real items remain:
1. **Code interpreter contexts** — long-lived Python/Node kernels in the
   guest so `/run-code` calls share variable state. Highest user value of
   anything left. Roughly: invm-agent gains a `kernel.spawn` op that
   forks `python -u` with stdin/stdout pipes; control plane keeps a
   contextId → kernel-pid map; `/run-code` accepts `context_id` and
   shoves source into the kernel's stdin.
2. **Volume subpath + multi-attach** — split `volumes.attached_to` into
   a `volume_attachments` table (volumeId, sandboxId, mountPath,
   subPath, readOnly). Host-agent's volume_N= cmdline arg learns about
   subPath. dnah-init in the guest bind-mounts the subpath. New
   endpoints `/v1/sandboxes/:id/volumes` for attach/detach.
3. **Dashboard fork-tree view** — render `forked_from_id` ancestry in
   the admin panel. UI-only, no backend change required.

## P3 — deliberately deferred

- LSP attach (TypeScript / Python language servers in toolbox)
- Computer Use / VNC / screen recording
- Domain-aware egress firewall (SNI inspection)
- Multi-region scheduling
- BYOC (deploy our control plane into a customer VPC)
- Per-org OTEL endpoint
- Cloud-storage FUSE mounts at template build time (gcsfuse / s3fs / r2)

## One-up bullets — what we have that Daytona/E2B don't

1. **`/fork` as a single API call** — Daytona experimental; E2B is two-step.
2. **Heartbeat-driven orphan-CH reconciler** — host-agent reports `ownedSandboxes`; control plane returns stale ones to reap. Closes the OOM cycle from deletes that race host-agent restarts.
3. **Stock-distro kernel + tiny install footprint** (~10 MB of binaries on Ubuntu LTS) vs Cube's 427 MB custom kernel.
4. **Per-command timeout** as a request body param (E2B has it; Daytona doesn't).
5. **Direct TCP `/exec` path** at ~8 ms p50 — bypasses the command queue.
6. **`POST /v1/templates/from-spec`** with floating-tag rejection on both image tag and version — a more guarded version of E2B's `Template().build()`.
