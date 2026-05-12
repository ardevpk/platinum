# GAPS — what's done, what's not, and how to finish

Honest table of what's working, what's partial, and the concrete fix-effort for each open item. Use this to prioritize the next ship.

## Done (working in production at `51.159.202.231`)

| Area | What works |
|---|---|
| **Bare-metal microVMs** | Cloud Hypervisor v51.1 + KVM on Scaleway EM-B130E. SMT off, KSPP hardened, XFS+reflink loop file. |
| **Provisioning** | POST /v1/sandboxes → running VM in 32 ms (warm pool) / 60 ms (snapshot restore) / 1.1 s (cold boot fallback). CPU/RAM/disk knobs. Scheduler with `FOR UPDATE` capacity tracking. |
| **Templates / Images** | dnah-base (Alpine 3.20 + sshd + invm-agent). Build-from-Docker (`infra/scripts/template-from-docker.sh`) — verified with python:3.13-slim. XFS reflink for instant per-VM rootfs. |
| **Fast Start / Resume** | Warm pool of pre-restored VMs (atomic SQL claim, sub-10 ms). Snapshot template + `MAP_PRIVATE` + KSM = ~9.5 MB unique resident per clone. Beats Cube on every per-claim percentile. |
| **Snapshots / Restore / Clone** | snapshot 55 ms, restore+resume 37 ms, snapshotTemplate + restoreClone (with reconfigure_net for per-clone IPs). |
| **Persistence** | Persistent volumes (survive sandbox replacement). Stop/start preserves IP + rootfs + files. |
| **Stop / Start** | POST /:id/stop pauses + ch-remote snapshot to /var/dnah/data/vms/<id>/stop-snap/. POST /:id/start re-creates same TAP/MAC, restore, resume. Same internal IP, marker file persists. Measured stop=176ms, start=93ms. |
| **Access / Networking** | dnah-br0 bridge over /16, nftables masquerade NAT. Edge proxy on :80 with HTTP + WebSocket reverse proxy. nip.io wildcard DNS for per-port URLs. HMAC tokens on default-private exposures. |
| **SSH** | sshd in template, `ssh_keys[]` injected at create via invm-agent file API. POST /:id/ssh-keys updates later. Verified `ssh root@<internal_ip>` returns shell. |
| **Files** | PUT/GET/stat/list/mkdir/delete on /v1/sandboxes/:id/files. Streaming through invm-agent over TCP. 25 MB roundtrip in ~100 ms. SHA-verified. |
| **Exec / Terminal** | POST /exec direct TCP control-plane → invm-agent (5 ms p50). WS terminal via xterm.js + bash PTY. |
| **Reconciliation** | Background worker every 30s: stuck-provisioning → failed-start, phantom running (no invm-agent ping) → failed-start, orphan host_commands → failed. |
| **Billing** | Uptime sampler every 60s. GET /v1/billing/usage rolled up by event_type + size_class. Verified $0.0319 / 2-min sandbox. |
| **Auth / API / SDK / CLI** | API keys with org scope. TS SDK + Python SDK + `dnah` CLI. Mini admin panel at /_admin/. |

## Partial (works but not production-grade)

| # | Item | What's there | What's missing |
|---|---|---|---|
| P1 | **Multi-host cluster** | Scheduler picks healthy host via heartbeat-age filter; host registration; cluster model in DB | Only 1 host actually deployed. Need a 2nd Scaleway box, run host-agent against same control plane, demo cross-host placement. (~half day) |
| P2 | **Web dashboard** | htmx mini-panel at /_admin (Hosts, Sandboxes, Templates, Commands, Audit, Terminal) | Not a polished React/SPA dashboard. Missing: per-org views, billing roll-up, snapshot UI, log streaming. (~2 days for a tasteful React port) |
| P3 | **Tests** | verify/ has e2e.sh, mega-e2e.sh, multiport.sh, perf-coldstart.sh, cube-bench.sh, snap-restore-e2e.sh, ws-proxy-e2e.sh, stop-start-e2e.sh | No CI, no unit tests, no chaos tests. (~half day for GitHub Actions + a few unit tests around scheduler.ts and warmPool.ts) |
| P4 | **GPU support** | CH supports VFIO; not blocked architecturally | Scheduler doesn't know about GPU resources. Sandbox config doesn't accept `gpus`. No template includes the right kernel modules. (~1-2 days incl. an actual GPU box) |
| P5 | **Sustained throughput beyond pool** | Warm pool is sub-10 ms claim; restore-clone is 37 ms in isolation | Snapshot mutex serializes restores at ~10/sec on a single template. See per-VM netns fix below. |
| P6 | **Image versioning** | Templates have a `version` column | No content-addressable hash; no template promotion flow; no rollback. (~1 day) |

## Not done (concrete plan for each)

| # | Item | Effort | Plan |
|---|---|---|---|
| N1 | **External SSH** (host port-forward) | ~3 h | Per-sandbox unique TCP port (e.g., 30000+ipNum) on host, nftables DNAT to internal_ip:22. POST /:id/ssh returns `ssh root@host -p 30123`. Or implement an SSH-over-WebSocket relay so the existing edge proxy works. |
| N2 | **Archive / cold storage** | ~1 day | Tier the snapshot dir: stopped >24h → tar+zstd → upload to S3-compatible (Scaleway Object Storage). On start, lazy-fetch chunks. Track in `snapshots.tier` column ('hot' \| 'archived'). |
| N3 | **Migration** (cross-host) | ~1 day | snapshot on source host → rsync snapshot dir over SSH → restore on target host with new TAP/IP. Scheduler hint: `target_host_id` in start command. Drain mode for host: queue every running sandbox for migration to least-loaded host. |
| N4 | **Per-VM netns** (kill snapshot mutex) | ~1 day | Each clone runs CH inside its own `ip netns`. veth pair to dnah-br0 with unique external IP. TAP inside netns at snapshot's internal IP — no L2 collision. Removes snapshot serialization, lifts sustained throughput from ~10 to ~100 sbx/sec on 6 cores. |
| N5 | **Template versioning + content addressing** | ~half day | Hash kernel+rootfs, store under `/var/dnah/data/templates/<sha256>/`. Templates table gains `digest` column. Multiple versions can coexist; old versions GC'd when no sandbox references them. |
| N6 | **Org-level quotas** | ~half day | `orgs.cpu_quota`, `orgs.ram_mb_quota`, `orgs.disk_gb_quota`. Pre-create check sums org's running sandboxes against quota. 429 with `Retry-After` if over. |
| N7 | **Metrics endpoint** (Prometheus) | ~2 h | `/metrics` exposes per-host, per-org gauges + counters. Hook into existing reconciler+billing samplers. |
| N8 | **Polished React dashboard** | ~2 days | Replace mini-panel with a React + tRPC client. Per-org views, billing breakdown, log stream, snapshot tree. |
| N9 | **Chaos tests** | ~1 day | Random kill of CH process, host-agent, control-plane. Network drop on bridge. Verify reconciler heals everything within 60s. |
| N10 | **Audit-log retention + export** | ~half day | `audit_events` rolled up to daily JSONL, uploaded to S3 monthly. Policy for org-readable views. |

## Performance-limit items (architectural, longer term)

| # | Item | Effort | Why |
|---|---|---|---|
| L1 | **eBPF SNAT (Cube's CubeVS pattern)** | ~3 days | Lets every clone use the same internal IP without netns overhead. Frees ~5 MB per VM from veth. |
| L2 | **virtio-pmem rootfs** (DAX) | ~1 day | Replace `--disk path=...` with `--pmem`. Guest reads through host page cache, no virtio-blk per-IO overhead. Closes more of the per-clone memory gap to Cube. |
| L3 | **In-VM agent in Rust** | ~3 days | Current Go binary is ~2.4 MB resident. Rust port with strip+lto would land closer to 200 KB, helping the <5 MB-per-clone target. |
| L4 | **Smaller kernel build** | ~2 days | Custom vmlinux with only the modules we need (virtio_net, virtio_blk, ext4) statically built in. Boot time floor drops from ~1100 ms to ~400 ms. |

## Out of scope for this trial

- Hardware multi-tenant FRs (TEE/SEV-SNP)
- Cross-region replication (single region for now)
- Marketplace for community templates
- Web IDE
