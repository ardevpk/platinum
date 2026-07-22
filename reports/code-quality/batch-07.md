# Code Quality Review — batch 07

## `hosts/host-agent/cmd/host-agent/snapshot.go` (1362 lines)

health: **messy** (correct and heavily-commented, but the clone/restore machinery has 3x-duplicated logic and one 325-line function)

### Findings

- **MISSED-SIMPLIFICATION | L177-502, L709-946 | `restoreVM`'s clone branch and standalone `restoreClone` re-implement the same "materialize a clone from a snapshot dir" recipe three times | Extract one shared helper**
  `restoreVM`'s `clone` branch (L260-312), `restoreVM`'s non-clone branch (L313-391), and `restoreClone` (L736-780) all do the identical sequence: reflink source rootfs → `patchSnapshotConfig` → write `config.json` into a per-jail `snap/` dir → symlink `state.json`+`memory-ranges` from the source snapshot dir → teardown-on-error for TAP/IP. That's ~150 lines of copy-pasted CoW+patch+symlink ceremony (with subtly different error-cleanup closures each time — `cleanupNet` in one branch, inline teardown in the others). Code-judo: pull it into one function, e.g.
  `materializeSnapshotClone(srcSnapDir, srcRootfs, jailDir string, oldMac, newMac, tapName, vfsdSock string) (snapDir string, cleanup func(), err error)`,
  and call it from all three sites. This deletes the duplication *and* the risk of the three copies drifting (they've already partially drifted: `restoreClone` passes `""` for vfsd socket where the others pass a real path, and cleanup logic differs subtly between the three).

- **SIZE | L177-502 (`restoreVM`, ~325 lines) and L709-946 (`restoreClone`, ~237 lines) | Both functions blow past the ~150-line function guideline | Decompose along the seams that already exist in the comments**
  `restoreVM` interleaves: stale-socket cleanup, disk-only-snapshot fast path, config read, clone-vs-non-clone net/disk setup, virtiofsd start, CH launch, socket-wait, and clone-only post-resume networking (reconfigure_net + verify + clock/keepalive). Natural extraction points: `prepJailDir`, `loadSnapshotSource` (disk-only vs full), `setupCloneNetworking`/`setupRestoreNetworking` (folds into the `materializeSnapshotClone` helper above), `launchRestoredCH`, `postCloneNetworkingHandshake` (reconfigure_net + verifyGuestOnIP + clock/keepalive, shared with `restoreClone`'s tail which already duplicates this same handshake at L870-934). The handshake duplication between `restoreVM`'s clone path (L470-499) and `restoreClone` (L870-934) is itself a second instance of the same missed-simplification.

- **LEGIBILITY | L1060-1078 | Doc comment for `guestSyncClock` is orphaned above the unrelated `writeGuestEnv` function; `guestSyncClock` itself (L1111) has no leading comment | Move the comment block back onto its function**
  Looks like a comment got left behind during a reorder — `writeGuestEnv`'s own 4-line doc comment is squeezed in at L1074-1077 between the tail of `guestSyncClock`'s comment and the function it actually describes. Harmless today but will mislead the next editor who trusts the comment placement.

- Clean/good: `snapTemplateLock`'s refcounted mutex map (L521-564) is a genuinely nice fix for a real leak, well explained. `patchSnapshotConfig` (L956-1051) is dense but each field-rewrite is justified by a concrete verified failure mode in its comment — appropriate given the domain. `verifyGuestOnIP` (L671-707) is a good example of the file's style: hairy but each decision is load-bearing and documented.

---

## `packages/mcp/src/server.ts` (1281 lines)

health: **ok** (individually well-designed tools, but the registration layer is one oversized function with heavy repeated ceremony)

### Findings

- **STRUCTURAL-REGRESSION-adjacent / SIZE | L220-1280 | `buildServer` is a single ~1060-line function registering all 11 tools inline | Split into per-group registrar functions over a shared context**
  Everything from `run_command` through `template_list` is registered inside one function body. Concrete remedy: build a small `ToolCtx` object once (`{ resolveSandbox, withRecovery, toolError, execResult, notes helpers, client, opts, perms }`) and move each tool group into its own module/function: `registerExecTools(server, ctx)`, `registerFsTools(server, ctx)`, `registerSandboxManageTools(server, ctx)`, `registerReadOnlyTools(server, ctx)`. `buildServer` itself shrinks to ~40 lines: build ctx, call the four registrars, return server. Each resulting file is independently readable and testable without holding the whole 1281-line file in your head.

- **MISSED-SIMPLIFICATION | repeated 13× (e.g. L437-451, L511-588, L619-661, L680-699, L720-750, L768-799, L813-842, L863-896, L1102-1126, L1140-1172, L1187-1203, L1230-1245) | Every tool handler repeats the same `notes:[]` → `resolveSandbox` → `withRecovery` → `catch → toolError(e, sandbox_id)` scaffold | Collapse into one generic wrapper**
  The boilerplate is identical in shape across every sandbox-bound tool: declare `notes`, call `resolveSandbox(sandbox_id, access, notes)`, wrap the SDK call in `withRecovery(...)`, catch and route through `toolError(e, sandbox_id)`. A generic helper — e.g. `defineSandboxTool(server, name, spec, { access, allowStart }, async (sbx, args, notes) => ToolResult)` that internally does the resolve/withRecovery/catch dance once — would delete this repetition across all 13 call sites and make the domain logic (the part that actually differs per tool) the only thing visible in each registration. This is the single highest-leverage cleanup in the file: it doesn't just shorten it, it removes an entire class of "did this tool forget to call toolError / wrap in withRecovery" review burden.

- Clean/good: the egress mini-DSL (`EgressPolicy` discriminated union, `toSdkPolicy` dispatcher at L151-158, `egressHuman` at L164-177) is a good example of pushing an inverted, footgun-y external vocabulary behind one well-commented translation boundary instead of leaking it through the tool surface — exactly the "policy object" pattern this review asks for elsewhere. `mapPool`, `toExecLike`, `mcpFetch` are small, single-purpose, and legitimately reused (not thin wrappers) — keep as-is. `resolveSandbox`/`withRecovery`'s *documentation* (the big comment blocks at L237-244, L297-309) is unusually good — the wrapper-extraction above should preserve it, not lose it.

### Dead code / unused exports
No dead code, no unused exports, and no TODO/FIXME/HACK markers found in either file (grep confirmed empty for both).
