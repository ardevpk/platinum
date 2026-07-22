# Code quality review — batch 24

## hosts/host-agent/internal/cas/integration_test.go
health: ok

- [MISSED-SIMPLIFICATION | 93-111 | The test claims to verify materialize pulls "everything from S3" via an isolated chunk cache, but `tmpChunkDir`/`origChunkDir` are both discarded (`_ = tmpChunkDir`, `_ = origChunkDir`) and the comment admits it "can't actually rebind the const at runtime" — so the isolation the test doc-comments promise never happens; it silently degrades to testing against the shared global `LocalChunkDir`, which can hide real cache-staleness bugs and makes runs order-dependent. | Make `LocalChunkDir` a package `var` (or thread a `chunkDir` field through `Materializer`) so tests can actually override it instead of writing 15 lines of comment explaining why the isolation doesn't work. Delete the dead `tmpChunkDir`/`origChunkDir`/`t.Cleanup` scaffolding once real injection exists.]
- [LEGIBILITY | 96-100 | Empty no-op `t.Cleanup` with only a comment inside — dead code left as a placeholder. | Delete the whole block; nothing to clean up once the var-injection above lands.]

No TODO/FIXME markers. Not dead — this is the only integration test for the CAS package and is gated behind env vars, which is a legitimate pattern.

## hosts/host-agent/cmd/host-agent/egress.go
health: ok

- [MODULARITY | 118-179 | `removeEgressJumps` and `cleanExistingJumps` duplicate the exact same "list forward chain → find matching line → parse `# handle N` → delete rule by handle" logic, differing only in the line-match predicate. | Extract `deleteForwardRulesWhere(matches func(line string) bool)` once; pass a jump-target predicate for teardown and a legacy/current predicate for the pre-insert cleanup. Removes ~25 duplicated lines and the risk of the two copies drifting (e.g. one gets the trailing-space anti-prefix-collision fix, the other doesn't).]
- [LEGIBILITY | 6-13 vs 22-33 | The package-level doc comment and `applyEgressPolicy`'s own doc comment restate the same mode-table and threat-model paragraph almost verbatim. | Keep the explanation in one place (package doc) and have the function comment just reference it ("see package doc for the mode semantics").]

Well-reasoned inline comments explaining real production incidents (iifname-vs-ip-saddr bug, silent-chain-delete-failure) — this is exactly the kind of comment that earns its keep. No dead code, no TODOs.

## hosts/host-agent/internal/cas/manifest.go
health: clean

No structural findings. Small, single-purpose, well-documented (including a real historical tuning log for `defaultParallelism` that justifies the magic numbers instead of leaving them bare). No TODO/FIXME, no dead exports — `DefaultParallelism()`, `chunkSizeFor` etc. all appear to be used by sibling files in the package (upload/materialize, not in this batch).

## apps/web/app/_landing/journey/scene6-planck.ts
health: clean

No structural findings — a self-contained `JourneyScene` implementation with clear responsibility boundaries (build/update/resize/dispose) and no state leakage. Shader is inlined but that's idiomatic for three.js scenes of this kind, and this is consistent with sibling scene files per the landing journey pattern.

## hosts/host-agent/cmd/host-agent/observability.go
health: clean

No structural findings. Panic-preserving `guard()`, noise-filtering `BeforeSend`, and no-op-until-configured `initObservability` are each a single clear responsibility. Good example of a small file that doesn't need decomposition.

## infra/deploy-bundle.sh
health: ok

- [BOUNDARY | 69-157 | An ~90-line remote bash script is embedded as a heredoc string inside this bash script (with the added indirection of `\$`-escaping every remote variable reference so it survives local heredoc interpolation). This is de facto a second, untested, unlintable script living inside the first — shellcheck can't meaningfully check the `<<EOF` body, and any escaping mistake (missed `\$`) fails silently at deploy time on a remote host. | Extract the remote block into its own checked-in script (e.g. `infra/scripts/deploy-bundle-remote.sh`), `scp` it over, and `ssh host bash /tmp/.../deploy-bundle-remote.sh <version>`. Gets real shellcheck coverage, normal variable syntax (no `\$` escaping), and the remote logic becomes independently testable/diffable.]
- [SIZE | whole file, 173 lines | Not over the 1000-line bar, but it does five distinct jobs in one script: build, stage, remote-install, migrate, verify. | Given the extraction above, this becomes a thin orchestrator (build → for-each-host: scp remote script + ssh run it → probe) which is the natural size for this file already; no further split needed once the remote script is externalized.]

No dead code; comments document real past incidents (the `--filter protect node_modules`, the migration-before-swap ordering) which is valuable context, not debt.

## infra/scripts/pg-diag.sh
health: clean

No structural findings. Clean section-function + `case` dispatcher pattern; each `show_*` is independent and the CLI surface (`all|backends|long|locks|apps|slow|tables|queue`) maps 1:1 to sections. Good model for a diagnostics script.

## apps/api/src/leader.ts
health: clean

No structural findings — the file earns its length with the doc comment explaining a genuinely subtle distributed-systems tradeoff (why not `pg_advisory_lock` under a pooler). `createLeader(scope)` factory cleanly generalizes to the two-scope (`global`/`region:<x>`) requirement without a special-cased branch; `regionLeader === globalLeader` fallback avoids double-instancing at the single-region degenerate case. Backward-compat exports (`isLeader`, `runAsLeader`, `releaseLeadership`) are thin but justified — real external call sites, not needless indirection.

## apps/api/src/email/templates/usageLimit.ts
health: ok

- [MISSED-SIMPLIFICATION | 15-24 vs invite.ts:25-50 | `esc()`, the `C` palette object (all 8 keys, identical values), and the `MONO` font stack are byte-for-byte duplicated between `usageLimit.ts` and `invite.ts` (confirmed: `invite.ts:39-50` and `invite.ts:25-31`). The outer HTML shell (doctype/head/body/table wrapper, brand-bar `<tr>`, CTA button table, "paste this link" paragraph, footer `<tr>`) is also duplicated near-verbatim between the two files' template literals (usageLimit.ts:83-98, 140-147 vs invite.ts:63-78, 92-99). | Extract a shared `apps/api/src/email/templates/_shell.ts` (or `shared.ts`) exporting `esc`, `C`, `MONO`, and a `renderEmailShell({ subject, badge, body, footer })` function that both templates call with just their differing inner content (hero banner vs role box). Any future third email template gets the shell for free instead of a third copy-paste.]

No TODO/FIXME. Not dead — actively wired into a usage-limit/alert flow. The severity-scatter glyph grid (lines 76-131) is visually elaborate but each piece is used and the file stays a single `renderUsageEmail` responsibility; not flagging as spaghetti since it's declarative table markup, not branching logic.
