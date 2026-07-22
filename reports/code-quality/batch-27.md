# Code Quality Review — Batch 27

## infra/scripts/providers/aws.sh
health: ok

- [MODULARITY | 129-136 | Remote SSH command string interpolates `PT_API_URL`, `PT_BOOTSTRAP_TOKEN`, `PT_ADMIN_TOKEN`, `PROVIDER_ID` unquoted into a `sudo ...` remote shell string (only `PT_DATABASE_URL` is single-quoted) | quote every interpolated var the same way `PT_DATABASE_URL` is (`'${VAR:-}'`), or build the remote invocation as an array passed through `ssh ... bash -s` with env piped in, so a token containing `$`/backticks/quotes can't break out of the remote shell.]
- [LEGIBILITY | 85-111 | GPU vfio-pci bind logic is a 25-line heredoc embedded mid-script, gated by a single SKU string match (`g4dn.metal`) | if more GPU SKUs are added this special-case will multiply; extract to `infra/scripts/providers/aws-gpu-bind.sh` and dispatch by a SKU→profile table instead of a growing `if` chain.]

Otherwise this is a well-scoped, single-purpose provisioning script with a clear documented contract (stdout JSON envelope, stderr-only logging) and no real spaghetti — the linear 5-step structure matches the linear task.

## apps/api/src/invites.ts
health: ok

- [BOUNDARY | 46 | `createInvite(c: any, ...)` takes an untyped Hono context, losing all type safety on `c.set`/`ctxActor(c)` | type it as `Context` (already imported style used in adminGate.ts) so the audit-context contract is checked at compile time.]
- [MODULARITY | 50-52 vs 56-60 | Same file mixes raw `db.execute<any>(sql\`...\`)` (membership check, pending-count) with drizzle query-builder `db.select().from(...)` (dedupe check) for equivalent "read a row" operations | standardize on the query builder for all three reads (or note that count/exists specifically need raw SQL) so the file has one idiom instead of two side by side, which is what actually causes future drift the header comment warns about.]

Clean, well-documented "one code path for two callers" consolidation — good example of the extraction pattern this repo should use more of.

## apps/api/src/adminGate.ts
health: clean

No structural findings — small, single-responsibility state machine (`compileList`/`ipMatches`/`extractClientIp`) with a tagged-union `Rule` type instead of ad-hoc booleans, exactly the "policy object" shape this review is pushing other files toward. Good file to point to as a template.

## packages/sdk-ts/src/errors.ts
health: ok

- [MISSED-SIMPLIFICATION | 32-88 | Seven subclasses (`ValidationError`, `AuthenticationError`, `ForbiddenError`, `NotFoundError`, `ConflictError`, `RateLimitError`, `ServerError`) each repeat an identical 5-line constructor whose only job is `super(...)` + `this.name = '<ClassName>'` | collapse the boilerplate into one small factory, e.g. `function defineError(name: string) { return class extends PlatinumError { constructor(status, body, message, code) { super(status, body, message, code); this.name = name; } }; }` and declare each subclass as `export class NotFoundError extends defineError('NotFoundError') {}`. Keeps `instanceof` semantics (still real classes) and cuts ~45 lines of repeated ceremony down to 7 one-liners. `RateLimitError`'s extra `retryAfterSeconds` field is the one legitimate exception and keeps its own body.]

`errorFromResponse` (110-134) itself is a clean, appropriately-sized dispatcher — the smell is purely in the class boilerplate above it.

## hosts/host-agent/cmd/host-agent/observability_test.go
health: clean

No findings — well-scoped table-driven tests with a proper fake `Transport` (test double at the right seam) instead of network mocking. Good file.

## apps/api/src/compat/protocol.test.ts
health: clean

No findings — focused unit tests per concern (pagination, token mint/verify, revalidation, protobuf round-trip). Appropriately grouped `describe` blocks, no duplication worth extracting.

## apps/api/src/apps/github.ts
health: ok

- [BOUNDARY | 24, 39, 64-76, 91, 110-111 | Pervasive `any` on GitHub API responses (`callGitHub` returns `Promise<any>`, every caller then indexes untyped fields like `r?.repositories`, `r.token`, `x.full_name`) | define minimal response interfaces for the handful of GitHub endpoints actually used (installation-token, installation-repos, user-repos, user, installation) and have `callGitHub<T>()` return `Promise<T>`; today a renamed/typo'd field (`r.token` vs `r.access_token`) fails silently at runtime instead of at compile time.]
- [LEGIBILITY | 60 | Module-level mutable `tokenCache = new Map(...)` for installation tokens is a hidden singleton with no eviction beyond the implicit expiry check on read | fine at current scale; if this file grows more caches, consider a tiny `TtlCache<K,V>` helper shared across the apps module instead of ad-hoc Maps per integration.]

Otherwise a tight, well-isolated integration module exactly matching its own header comment ("everything that talks to GitHub lives here... removable with the apps feature") — good boundary discipline.

## packages/cli/src/commands/template.ts
health: clean

- [LEGIBILITY | 6 | `st()` status-color helper uses a positional string match (`/fail/`) that silently defaults anything else (including `'building'`) to yellow | not a real problem at this size but if more states are added, replace with an explicit `Record<TemplateState, PaintFn>` lookup so an unhandled state is a type error, not a silent yellow.]

Well-factored citty command file — `waitReady` polling loop is appropriately extracted, `build`'s branching between `--image`/`--repo` is a straightforward two-way exclusive check, not spaghetti.

## apps/web/app/_landing/journey/scene4-atomic.ts
health: clean

No findings — single-purpose `JourneyScene` implementation (shader constant + build/update/resize/dispose lifecycle matching the interface used by sibling scenes). GLSL noise function is inlined per scene rather than shared, but that mirrors the existing pattern across the journey scenes (not introduced here) and is a cross-file concern, not a defect in this file alone. Worth a follow-up note (not scoped to this file): if other `sceneN-*.ts` files duplicate the same `permute`/`snoise` GLSL block, that would be a good shared-module extraction.

## Dead files / unused exports
None of the 9 files are dead — all exports were traced to live callers:
- `aws.sh` — invoked by `apps/api/src/api/providers.ts` (per its own header contract).
- `invites.ts` — `createInvite`/`sendInviteEmail` used by the two documented call sites.
- `adminGate.ts` — `makeAdminGate`/`adminAllowlistEnabled` wired into the admin routes.
- `errors.ts` — all 9 exported classes are the SDK's public error hierarchy.
- `apps/github.ts` — every export (`patAccount`, `installationAccount`, `exchangeOAuthCode`, `githubAppSlug`, `githubAppConfigured`, `connectionRepos`, `mintInstallationToken`, `connectionToken`) is imported and used in `apps/api/src/api/apps.ts`.
- `template.ts` — registered CLI subcommand tree.
- `scene4-atomic.ts` — `AtomicScene` registered in `journey-canvas.tsx`.

## TODO/FIXME/hack markers
None found in any of the 9 files — no `TODO`/`FIXME`/`HACK`/`XXX` markers present.
