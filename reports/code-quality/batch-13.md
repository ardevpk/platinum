# Code Quality Review — batch 13

Files reviewed (all read in full):
- `apps/api/src/api/auth.ts` (698 lines)
- `packages/cli/src/commands/sandbox.ts` (679 lines)
- `hosts/host-agent/cmd/host-agent/templates.go` (614 lines)
- `hosts/host-agent/cmd/host-agent/vsockrpc.go` (563 lines)

No TODO/FIXME/HACK/XXX markers in any of the four files. No dead files detected — all four are live route/command/handler trees wired into their respective routers (Hono app, citty subCommands, http.ServeMux).

---

## apps/api/src/api/auth.ts

health: ok

- [BOUNDARY | 230, 338, 366, 396 | Ad-hoc `require('drizzle-orm').sql` (with an inline `/* eslint-disable */`) used in four places even though `sql` is already imported at the top (line 14) and used everywhere else in the same file (e.g. 84, 91, 307, 437) | Delete the four `require(...)` calls and use the imported `sql` tagged template directly — removes the eslint-disable, the mixed-module-system smell, and the risk that require() behaves differently under whatever bundler/ESM config the API uses.]
- [SPAGHETTI | 362–370 vs 391–401 | The "can't remove/demote the last owner" guard (count owners, reject if ≤1) is duplicated almost verbatim across `DELETE /orgs/members/:userId` and `PATCH /orgs/members/:userId` | Extract a single `assertNotLastOwner(orgId, targetUserId, targetCurrentRole)` (or `countOwners(orgId)`) helper in this file or a shared `orgs.ts` module; both handlets then just call it and branch on the returned error.]
- [SPAGHETTI | 544–551 vs 598–599 | The "invite is addressed to a different email" ownership check is duplicated between `/orgs/invites/accept` and `/orgs/invites/:id/decline` (fetch caller's user row, lowercase-compare emails, 403 on mismatch) | Extract `assertInviteEmailMatches(inv, callerUserId)` returning either `{ok:true}` or the 403 payload; both handlers call it instead of re-deriving `u` and re-comparing.]
- [MODULARITY | 258–266 vs 572–580 | "Audit against the target org, not `auth.orgId`" pattern (`(c as any).set('audited', true)` + `ctxActor(c)` + manual `auditRaw({...})`) is duplicated for org-create and invite-accept, including the `as any` cast | Add an `auditForOrg(c, orgId, action, {resourceType, resourceId, metadata})` wrapper in `../audit` that does the `set('audited', true)` + `ctxActor` + `auditRaw` dance once, typed, so call sites don't need the `as any` escape hatch.]
- [LEGIBILITY | 74–103 | `/me` mixes three concerns inline (identity, linked-provider detection, org-membership list) with `any`-typed locals (`user: any`, `activeOrg: any`, `orgs: any[]`) | Not urgent given the route's small size, but if it grows again, split into `loadIdentity()`, `loadLinkedProviders()`, `loadMemberOrgs()` helpers with real return types instead of `any`.]

Genuinely clean: the API-key mint path (627–685) is a good example of the file's style at its best — one clearly-commented privileged-scope gate, straight-line control flow, no incidental complexity.

---

## packages/cli/src/commands/sandbox.ts

health: clean

- [LEGIBILITY | 534–543 | `lifecycle(name, verb, doneVerb)` factory is exactly the right move already applied to stop/start/pause/resume/archive — flagging as a **positive pattern**, not a finding, and the template other command files in this package should copy for their own repetitive verb-commands (e.g. is `templates.ts` doing the same?).]
- [MODULARITY | 589–663 | `ssh` command's cleanup/idle-timer/half-duplex-WS logic is a self-contained ~75-line state machine (raw-mode stdin, idle timer, ws lifecycle) that's the most complex thing in the file, but it's already isolated inside one `run: handler(...)` and doesn't leak into anything else — no action needed, just noting it's the file's complexity ceiling and a good candidate to extract into `../ssh.ts` only if a second command ever needs the same PTY-over-WS dance.]

No structural or spaghetti findings — command definitions are uniform, thin, and each maps 1:1 to one API call plus formatting. `COLS`, `AGE`, `stateColor`, `waitFor`, `previewUrlOf` are reused across commands correctly, not duplicated per-command.

---

## hosts/host-agent/cmd/host-agent/templates.go

health: messy

- [MISSED-SIMPLIFICATION | 163–177, 318–332, 426–440, 581–595 | The exact same `scriptCandidates := []string{PT_TEMPLATE_BUILDER, "/home/ubuntu/.../template-from-docker.sh", "/opt/platinum/.../template-from-docker.sh"}` resolution loop (env override → two hardcoded fallback paths → `os.Stat` probe → `"not found"` error) is copy-pasted verbatim in all four build functions | Extract `resolveTemplateBuilderScript() (string, error)` once; every build fn calls it and propagates the error. Deletes ~60 duplicated lines and removes the risk of the four copies drifting (e.g. one gets a new fallback path and the others don't).]
- [MISSED-SIMPLIFICATION | 189–213, 336–355 (spec-build hands off, lines 316–355), 444–462 (context-build), 599–613 (git-build) | The "hand the built image to template-from-docker.sh" block — build `sargs`, `maybeSudo`, `lowPrioBuildCommand`, run, append+redact logs, truncate to 32 KiB, verify `rootfsPath` exists — is duplicated near-verbatim across `buildTemplateFromImage` (inlined) and the tail of `buildTemplateFromSpec`/`buildTemplateFromContext`/`buildTemplateFromGit` (three copies) | Extract `runTemplateFromDockerScript(ctx, imageOrTag, name, entrypoint string, sizeMb, maxSizeMb int, rootfsPath string, skipPull bool) (logs string, err error)` that does script resolution (reusing the helper above) + arg building + exec + redact + truncate + rootfs-exists check in one place. The four `buildTemplateFrom*` functions shrink to: prep-the-input-into-an-image-or-tag, then one call to this shared tail. This is the single highest-leverage cut in the file — collapses ~150 lines of triplicated control flow into one ~40-line helper called 4x.]
- [MISSED-SIMPLIFICATION | 202–204, 310–312, 345–347, 418–420, 453–455, 573–576, 604–606 | The "truncate logs to last 32 KiB with a `…(truncated)…\n` prefix" snippet is repeated 7 times (twice inconsistently — 310–312 and 418–420, 573–576 don't add the `…(truncated)…` prefix that the other four do, so the frontend gets an unmarked truncation on the error path of spec/context/git builds vs a marked one on their success path) | Extract `truncateLogs(logs string) string` (or `truncateLogTail`) as a single function; fixes the inconsistency as a side effect (a real, if minor, correctness smell hiding inside the duplication).]
- [MODULARITY | 150–356 vs 358–463 vs 465–614 | `buildTemplateFromImage`/`FromSpec`/`FromContext`/`FromGit` are four top-level functions that differ only in (a) how they produce a local image/tag and (b) minor per-source metadata, but each re-implements the full acquire-slot/prune/ensure-modules/hand-off skeleton | Once the two helpers above exist, consider a small `buildSkeleton(ctx, params, produceImage func() (imageRef string, logs string, err error)) (string, error)` that owns slot acquisition, `ensureGuestModulesForBuild`, `defer prunePodmanImages`, and the final hand-off — each `buildTemplateFrom*` becomes just the `produceImage` closure (Dockerfile-from-spec, download+extract, git clone+nixpacks). This is the "code judo" move: the four functions stop being four copies of the same shape and become one shape with four small strategies plugged in.]
- [LEGIBILITY | 240–286 | `buildTemplateFromSpec`'s inline step-DSL switch (env/workdir/user/run/pip/npm/apt/copy) silently no-ops on an unknown `op` (comment at line 221 says "callers should send valid ops") | Low priority given it's an internal API surface, but a stray `default: return df.String(), fmt.Errorf("unknown step op %q", op)` would turn a silent typo into an actionable build error instead of a template that quietly omits a step.]

Genuinely clean pieces: `redactSecrets`/`redactionPatterns` (36–69) and `sizeFlags` (138–148) are exactly the right size and single-purpose — no notes.

---

## hosts/host-agent/cmd/host-agent/vsockrpc.go

health: ok

- [MODULARITY | 375–563 | `shareHandler` is already extracted out of `startVsockRPCProxy` specifically for testability (per its own doc comment at 371–374) — good call, no finding.]
- [LEGIBILITY | 125–153 | `checkAuthM`/`checkAuth` (method-list + bearer + sandbox-id-prefix gate) is a clean, reused closure across all three vsock routes — good pattern, no finding.]
- [SPAGHETTI (minor) | 440–457 | The "resolve the deepest existing path component and require it stay under `realRoot`" symlink-escape guard is a hand-rolled loop (walk up `filepath.Dir` until `EvalSymlinks` succeeds) embedded inline in the general-purpose `shareHandler` | Small and well-commented, but it's exactly the kind of "resolve a safe real path under a root" logic that's easy to get subtly wrong and worth being a named, unit-testable function (`resolveWithinRoot(root, rel string) (string, error)`) rather than inline in the HTTP handler — would also let `get`/`put`/`delete` share one path-resolution call instead of the handler doing `filepath.Clean` + `filepath.Join` + prefix-check + symlink-walk all inline before the `switch`.]
- [LEGIBILITY | 459–561 | The per-op `switch` (list/stat/get/put/mkdir/delete) is long but each case is short, single-purpose, and doesn't share meaningful logic beyond `httpStatusForFsErr` (already extracted elsewhere) — no structural finding, just noting it's the file's size driver and is fine as-is.]

No duplication, no dead code, no boundary smells (errors are properly wrapped, no stray `any`-equivalents in Go). This file is the healthiest of the four.

---

## Dead / unused

- No dead files. No unused exports observed (all exported/package-level functions in the Go files are called from `main.go`/route wiring per their own doc comments; all TS route/command trees are mounted).
