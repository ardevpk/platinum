# Code Quality Review — Batch 19

## hosts/host-agent/cmd/host-agent/vsockclient.go
health: ok

- **BOUNDARY | line 244 | `guestExec` returns `(any, error)` instead of a typed struct | This forces every one of its 5+ callers (`volumes.go`, `pause.go`, `share.go`, `main.go`) to do `res.(map[string]any)` then `.(string)`/`.(int)` coercions on `stdout`/`stderr`/`exit_code`/`error`. `volumes.go:189-206` even carries two standalone helper functions (`exitCodeOf`, `asString`) purely to paper over this, and their own doc comment records that the untyped path already caused a real bug (`.(float64)` silently matching zero and masking exec failures). Remedy: change `guestExec` to return the existing `guestResp`-shaped struct (or a small `GuestExecResult{Stdout, Stderr string; ExitCode int; Error string}`) directly. Delete `exitCodeOf`/`asString` and every `.(map[string]any)` call site — the type coercion bug class disappears entirely rather than being guarded against.
- **LEGIBILITY | line 147-166 | `dialGuestVsock`'s CONNECT-reply reader does a byte-at-a-time `conn.Read(buf)` loop | Works, but a `bufio.Reader.ReadString('\n')` with a bounded `io.LimitReader` says the same thing in 3 lines instead of 15 and drops the manual `len(hdr) > 64` guard logic.
- Otherwise this file is a clean, well-commented boundary layer — the historical-bug comments (stale iterErr, ping-vs-disk_stats liveness choice, CH-exited fast-fail) are genuinely useful and not noise.

## hosts/host-agent/cmd/host-agent/vsockrpc_share_test.go
health: clean

- No structural findings. This is a well-targeted adversarial test suite (path traversal, symlink escape, TOCTOU stress, size-cap gap) with an explicit `[LOCK]`/`[BUG]` legend. The TOCTOU and no-size-cap tests double as documentation of accepted risk (with rationale) rather than dead code — worth keeping as-is.
- Minor: `TestShare_PutHasNoSizeCap_DEMONSTRATES_DoS` and the TOCTOU test are effectively living TODOs (they assert the *vulnerable* behavior). Not a code-quality defect, but flag for tracking: the fix each documents (`PT_SHARE_MAX_PUT_BYTES` cap; `openat2(RESOLVE_BENEATH)`) is not implemented anywhere in this batch.

## infra/scripts/faa-test.sh
health: ok

- **MODULARITY | lines 154-273 | Every scenario repeats the same `wait_state ... || { bad "..."; cleanup "$sbx"; return; }` triple** across `scenario_stop_resume`, `scenario_rapid_cycles`, `scenario_functional`, `scenario_kortix_stress` (12+ occurrences). Remedy: a `require_state <sbx> <state> <timeout> <label>` helper that does the wait+bad+cleanup+return-on-failure in one call — collapses ~40 lines of repeated boilerplate to one-liners per assertion.
- No other structural issues; the scenario/budget/assert split is a reasonable shape for a bash test harness, and the comments (heartbeat-lag sleep, DELETE-then-poll-404 cleanup race) document real timing constraints instead of being cargo-culted.

## apps/web/app/page.tsx
health: ok

- Single server component, 280 lines, one big inline JSON-LD literal (lines 40-77) plus six `<section>` blocks — this matches the project's stated design (`AGENTS.md`: "flat is the rule, one frame per artifact") and each section delegates to its own component (`UseCases`, `Economics`, `Faq`, etc.), so the file itself isn't doing much logic — it's markup composition. Not flagging the inline-style density since that's an explicit, documented convention here, not incidental sprawl.
- **LEGIBILITY | line 22-28 | JSON-LD `@graph` literal is inlined in the component body** — could move to a `structured-data.ts` co-located with `FAQ_ITEMS`/`SNIPPETS` (which are already imported from sibling modules) for consistency, since every other piece of landing copy already lives in `_landing/*`. Low priority — it's static and correctly sourced from `FAQ_ITEMS` already.
- No dead code; the "RUNTIME/ACCESS parked" comment at line 228 is intentional and matches `AGENTS.md`.

## hosts/host-agent/cmd/host-agent/vfsd_supervisor_test.go
health: clean

- No structural findings. Root-cause test (`TestVirtiofsdBareExitOnDisconnect`), fix-proof test (`TestVirtiofsdSupervisorRespawns`), and negative/leak test (`TestVirtiofsdSupervisorStopsOnDeliberateTeardown`) form a tight, non-redundant triple — each earns its keep by testing a distinct invariant. `pidBoundToSock` is a small single-purpose helper, not over-abstracted.

## infra/zdt-probe/main.go
health: clean

- **LEGIBILITY | line 65-71 | `classify`'s `code >= 500` and `code >= 400` branches are byte-identical (`fmt.Sprintf("http_%d", code)`)** — collapse to a single `if code >= 400 { return fmt.Sprintf("http_%d", code) }`. Trivial, but it's dead duplication in an otherwise clean file.
- Rest of the file (4 concurrent probe types feeding one `timeline`/`note()` sink, then one aggregate report) is a clean, appropriately-sized single-purpose CLI tool — no decomposition needed at this size (~270 lines).

## infra/scripts/build-guest-rootfs.sh
health: ok

- **MISSED-SIMPLIFICATION | lines 169-244 | The kernel-module resolution + copy + zstd-decompress block is duplicated between this script and `infra/scripts/template-from-docker.sh`** (confirmed: `template-from-docker.sh` is 1150 lines and this script's own comment at line 168 says "Mirrors template-from-docker.sh (the primary builder)"). Two independently-maintained copies of "find the guest-kernel-matched modroot, hard-fail if vsock.ko is missing, copy the vsock/virtio/virtiofs .ko set, decompress .ko.zst, copy modules.* metadata" is exactly the kind of drift that already bit this codebase once (per the `HOST_KVER`-mismatch comment at line 160-164). Remedy: extract a `infra/scripts/lib/embed-guest-kernel-modules.sh` (params: `$WORK` staging root, guest vmlinux path) sourced by both builders — a fix or a new module only needs to land once.
- Otherwise appropriately defensive for a rootfs builder that produces an unrecoverable PID-1-panic artifact on failure (hard-fails on missing invm-agent, dynamic linking, missing vsock.ko, missing zstd) rather than shipping a broken image — good judgment calls, not spaghetti.

## hosts/host-agent/cmd/host-agent/volumes.go
health: ok

- **BOUNDARY | lines 159, 171, 189-200 | Downstream symptom of `guestExec`'s untyped return (see vsockclient.go finding)** — `rm0 := res.(map[string]any)` / `rm := res.(map[string]any)` plus the two coercion helpers exist solely to compensate. Fixing `guestExec`'s signature removes all of it from this file for free; no local-only fix needed here.
- No other structural issues: `attachVolume`/`detachVolume` are long (69 and 43 lines) but linear and single-purpose (snapshot-diff-attach-mount, then flush-umount-remove-fsync), each step has an inline rationale comment for a real historical bug it fixes (qcow2 auto-detect misfire, O_DIRECT EIO, stale page cache on re-attach) — this is earned complexity from a genuinely finicky hardware/guest interaction, not incidental mess.
