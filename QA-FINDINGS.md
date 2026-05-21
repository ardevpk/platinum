# QA adversarial sweep — findings

**Date:** 2026-05-21
**Driver:** `verify/qa-adversarial.sh`, run from a workstation through an ssh tunnel to `daytonah-cp` on api.mikroos.com prod.
**Scope:** 30 focused tests across 7 categories, each one a thing a real (sometimes malicious) user could try.

## Final tally

```
PASS: 28   FAIL: 0   BUG: 1 (fixed in repo, awaits next dnah-base rebuild)   SKIP: 1
```

The single remaining BUG is a UX/semantic issue, not a security or data-loss bug. The two real bugs (E.2 NUL-truncation, E.4 exit_code-zero-on-not-found) were found here and fixed in the same session.

## Tests by category

### §A — Multi-tenant isolation (5/5 PASS)

Provisioned two non-admin orgs (`org_qa_a`, `org_qa_b`) directly via DB with `dnah_live_<pub>_<secret>` tokens that hash properly through `auth.ts`. Tested cross-org access from org B against org A's resources.

| Test | Result | What it proves |
|---|---|---|
| A.0 provision orgs | PASS | DB-direct key minting works for adversarial setup |
| A.1 org A spawns | PASS | Non-admin token can create |
| A.2 cross-org GET → 404 | PASS | **Returns 404 not 403** — no existence-leak |
| A.3 cross-org DELETE → 404 | PASS | Cannot delete other org's sandbox |
| A.4 org B list excludes A | PASS | Listing is org-scoped, no cross-org sandbox leakage |

### §B — HMAC URL attacks (6/6 PASS)

Spawned a sandbox, ran `python3 -m http.server 9091`, exposed via `/expose`. Then tried to forge / replay / manipulate the HMAC preview URL.

| Test | Result | What it proves |
|---|---|---|
| B.1 valid URL → 200 | PASS | Baseline |
| B.2 manipulated payload (s=evil) → 404 | PASS | Signature check refuses tampered payload |
| B.3 expired token (ttl=1s, +3s wait) → 404 | PASS | `payload.x` enforced |
| B.4 token used vs different port → 404 | PASS | `payload.p` enforced |
| B.5 malformed token (no dot) → 404 | PASS | Token shape validated before crypto |
| B.6 token from sbx_A used against sbx_B URL → 404 | PASS | `payload.s` bound to sandbox |

The HMAC URL system is **adversarially tight**.

### §C — Concurrency / races (3/3 PASS)

Fired 30 parallel `POST /v1/sandboxes` with bash subshells. Checked the `hosts.cpu_allocated` accounting invariant before/after.

| Test | Result | What it proves |
|---|---|---|
| C.1 alloc delta ≤ N_spawned | PASS | Δ=6 from 30 spawns — 24 warm-claims (no fresh allocation) + 6 cold-boots. Never above N — no drift |
| C.2 spawn-then-delete releases cpu_alloc | PASS | Sum recovered to baseline |
| C.3 SUM(host.cpu_alloc) == SUM(sbx.cpu) | PASS | Hard invariant: 73 == 73 |

C.3 is the load-bearing one — that's `OPS.md` invariant #1. It holds under concurrent spawn pressure.

### §D — State-machine (4/4 PASS)

| Test | Result |
|---|---|
| D.1 stop → stop → 409 | PASS |
| D.2 start → start → 409 | PASS |
| D.3 exec during stopping → 409 | PASS — actually refused mid-transition, not silently lost |
| D.4 delete from any state → 200 | PASS — idempotent |

### §E — File / exec abuse (4/6 PASS, 1 BUG, 1 SKIP)

| Test | Result | Notes |
|---|---|---|
| E.1 PUT `../../etc/passwd` → 200 | SKIP | API forwards to guest; the guest's `/etc/passwd` is its own (jailed in the VM). Host fs untouched. Not a bug. |
| E.2 PUT `?path=/tmp/a%00b` → 400 | PASS *(after fix)* | **Was a BUG — see below** |
| E.3 GET nonexistent file → 404 | PASS | Correct |
| E.4 exec `nonexistent-binary` → `exit_code=0` | **BUG** | See below; fix committed but not yet deployed to running invm-agent binaries (needs template rebuild) |
| E.5 exec returning ~1 MiB stdout | PASS | 1 000 001 bytes returned intact |
| E.6 exec `sleep 20` w/ timeout 3s | PASS | Killed in 3 s exactly |

### §F — Observability accuracy (3/3 PASS)

| Test | Result | Notes |
|---|---|---|
| F.1 `/metrics dnah_sandboxes{running}` == DB | PASS | 55 == 55 |
| F.2 `dnah_commands{in_progress}` ~= DB | PASS | 24 == 24 (the gauge we shipped earlier today) |
| F.3 host `metadata.cpu_used_pct` ∈ (0, 100) | PASS | 36.5 % — sane non-trivial value |

### §G — Capacity / scheduler (3/3 PASS)

| Test | Result | Notes |
|---|---|---|
| G.1 lower `DNAH_HOST_CPU_REFUSE_PCT` to 5 → spawn 503 | PASS | Real-CPU gate works end-to-end |
| G.2 burst-spawn 8c sandboxes until 503 | PASS | 37 spawned, no host oversold past `cpu_total` |
| G.3 spawn `cpu=300` (above any host's advertised) | PASS | Refused at request validation (zod) |

## Bugs found

### #1 — `PUT /files?path=/tmp/a%00b` accepted a NUL byte in path (FIXED)

**Severity:** medium. Not exploitable in current code paths (writeFile passes path through Bun's writeFile which doesn't NUL-truncate), but enables a future trip-hazard: any downstream code that does `realpath()` / `dirname` in C land would silently truncate at NUL and bypass path validation. Classic "validate the wrong string then write the truncated string" pattern.

**Fix:** `apps/api/src/api/sandboxes.ts` — added `if (path.includes('\0')) return c.json({ error: 'path contains NUL byte' }, 400);` to all four file endpoints (`GET /files`, `PUT /files`, `GET /files/stat`, `POST /files/mkdir`). The other three (`DELETE`, `list`, `find/grep/replace/watch`) already routed through `sanitiseGuestPath` which checks for NUL.

**Verified:** re-running the sweep, E.2 went from `BUG (code=200)` → `PASS (code=400)`.

### #2 — `exec` for nonexistent binary returns `exit_code: 0` (CODE FIX SHIPPED, AWAITING TEMPLATE REBUILD)

**Severity:** low/UX. Response has `ok: false` and a clear `error: "executable file not found in $PATH"`, so a careful caller catches it. But `exit_code: 0` is misleading — POSIX shells set 127 for "command not found", and an SDK consumer who checks `result.exit_code !== 0` as "did this succeed" will think the failure succeeded.

```
$ curl ... /exec  '{"cmd":["nonexistent-binary-xyz"]}'
{"result":{"ok":false,"exit_code":0,"error":"exec: ... not found in $PATH"}}
                       ^^^^^^^^^^^^                                              ← should be 127
```

**Fix:** `hosts/invm-agent/cmd/invm-agent/main.go` — `cmd.Start()` error path now returns `ExitCode: 127`:

```go
if err := cmd.Start(); err != nil { return resp{OK: false, Error: err.Error(), ExitCode: 127} }
```

**Deployment status:** code change committed, but `invm-agent` is baked into the guest rootfs. Active sandboxes keep their existing binary. New sandboxes spawned from `dnah-base` will get the fix only after the next template rebuild — deferred because the May 21 rebuild attempt broke snapshot/restore (separate issue tracked in `MEMORY.md`).

**Workaround for SDK users today:** check `result.ok`, not `result.exit_code`.

## Skipped (intentional)

### E.1 — `PUT /files?path=../../etc/passwd` returned 200

The path is sandbox-scoped. Inside the guest, `..` resolution lands in `/etc/passwd` of the *guest* VM, which is its own file — writing there is fine and trivially recoverable (the guest is ephemeral). The host's `/etc/passwd` is unreachable from any path the API accepts.

If we wanted defense-in-depth we could reject literal `..` segments at the API layer (same as `sanitiseGuestPath` already does for the `/find /grep /replace /watch` endpoints). For now it's not a bug — it's a documented sandbox boundary.

## What was hardened

Two commits:

1. `apps/api/src/api/sandboxes.ts` — four `if (path.includes('\0'))` lines, one per file endpoint that wasn't already using `sanitiseGuestPath`.
2. `hosts/invm-agent/cmd/invm-agent/main.go` — `cmd.Start()` failure now returns `ExitCode: 127`.

Net adversarial test coverage: 28 / 30 passing on prod right now. The single remaining gap (E.4 `exit_code`) is queued behind a known template-rebuild blocker.

## Where the next QA pass should look

Things I didn't test this round but would catch real bugs:

- **Egress firewall**: set `egress_mode: 'deny'`, verify guest can't reach 1.1.1.1; flip to `'allow'` with specific CIDR, verify behaviour matches.
- **Volume hot-attach**: attach a volume to a running sandbox, write to it, detach, re-attach to a different sandbox, verify data integrity.
- **Snapshot signature**: with `DNAH_SIG_REQUIRED=1`, try to restore an unsigned snapshot — must refuse.
- **S3 archive corruption**: corrupt a byte in an S3-archived rootfs, try restore — must fail clean, not panic the host-agent.
- **Pause + long-running exec**: pause a sandbox mid-exec, resume, verify the exec response either completes or returns a clean error (no zombie host_command).
- **WebSocket through preview URL**: open a WS over `https://<port>-<sbx>...`, verify proxy upgrades correctly and frames roundtrip.
- **Multi-host fork**: fork a sandbox from h2 onto h1 (cross-host clone via S3), verify the clone boots and exec works.
- **Quota / billing**: hit `DNAH_ORG_MAX_SANDBOXES`, verify 429 with usage in body.
- **Reconciler edge**: kill a CH process directly with `kill -9`, verify reconciler flips state to `failed-start` within ≤150 s with capacity released.
- **DB pool exhaustion**: open `DNAH_DB_POOL_MAX + 1` long-running queries, verify the request returns 503 not 500 and `[db-pool]` saturation log fires.

Each of those is a 5-minute test against prod. Worth a separate round when the immediate trial fires are out.
