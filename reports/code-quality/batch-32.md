# Code quality review — batch 32

## infra/scripts/providers/scaleway.sh (103 lines)
health: ok

- [MODULARITY | 66-76 | GPU no-IOMMU bind logic is an inline heredoc identical in spirit to whatever aws.sh does for GPU binding | Extract the vfio-bind snippet to a shared `infra/scripts/lib/vfio-bind.sh` sourced by every provider script, so the "known limitation" comment (lines 13-17) and the bind logic live in exactly one place instead of being copy-pasted per provider.]
- [BOUNDARY | 85-99 | Five separate `base64` env vars manually assembled and interpolated into one long remote SSH command string | Build a single associative list (`OBS_VARS=(SENTRY_DSN SENTRY_ENV HEARTBEAT_URL ...)`) and loop to base64-encode + emit `KEY_B64=val` pairs, instead of five near-identical lines; also collapse the growing flat env-var list on line 96-98 into one `env_file` uploaded via scp/heredoc rather than a single 400-character command line — more robust against future additions and avoids the shell-quoting fragility already flagged in the code comment.]
- [LEGIBILITY | 33-39 | Inline python3 one-liner embedded in bash via heredoc-less `python3 -c "..."` with `$SKU` string-interpolated into python source | Minor risk of quoting/injection if SKU ever contains a `"`; pass via env var (`os.environ['SKU']`) instead of string interpolation for the two python invocations (lines 33-39, 46, 53).]

Otherwise this file is a clean, single-purpose provisioning script with good defensive comments; no dead code, no TODO/FIXME markers.

## packages/mcp/src/output.ts (103 lines)
health: clean

No structural findings. Small, well-documented, single-responsibility utility module (byte-capping for MCP payloads). Each function does one clear thing; comments explain non-obvious invariants (UTF-8 boundary snapping) rather than restating code. No dead exports apparent — all four exports (`capBytes`, `utf8Window`, `capList`, `capStrings`, `truncationNote`) are meaningfully distinct capping strategies, not near-duplicates. No TODO/FIXME markers.

## apps/api/src/orgLimits.caps.test.ts (101 lines)
health: clean

No structural findings — this is a well-scoped, comment-rich characterization test suite for the per-org caps resolver, each test isolated via `seed()`, no duplication that needs extracting. No TODO/FIXME markers. Not dead — actively locks in tier-resolution behavior described in the header comment.

## apps/api/src/compat/adapters.test.ts (101 lines)
health: clean

No structural findings. Pure translation-layer unit tests (e2b/daytona adapters), flat and readable, one assertion group per adapter direction. No duplication worth extracting — the `sampleRow` fixture is reused correctly across describe blocks. No TODO/FIXME markers.

## apps/web/app/contact/page.tsx (101 lines)
health: ok

- [BOUNDARY | 16-24 | `FIELD` is a `React.CSSProperties` object recreated as a module-level constant and spread (`{...FIELD, ...}`) inline for two variants (select, textarea) — fine at this size, but the pattern of inline style objects instead of the landing CSS classes (`.pt-frame`, etc. per AGENTS.md) duplicates styling that the design system already centralizes | If more forms are added, hoist to a `.pt-field` class in landing.css alongside the other `.pt-*` primitives already documented in AGENTS.md, rather than growing inline style objects per page.]
- [LEGIBILITY | 33-46 | `submit` handler has no client-side validation beyond the browser's `required`/`type=email`, and swallows all fetch failures into one generic `'error'` state | Acceptable for a simple contact form; no remedy needed unless product wants field-level errors.]

Small, focused, single-purpose page component. No dead code, no TODO markers.

## packages/mcp/src/errors.ts (101 lines)
health: ok

- [SPAGHETTI | 46-67 | The `NotFoundError` branch nests three sequential special cases (precise `sandbox_not_found` code, precise `path_not_found` code, then legacy `isPathNotFound` sniffing, then a final catch-all) that duplicate near-identical message text in two places (lines 49-51 and 64-66 are the same message repeated) | Code-judo: replace the branching cascade with a small lookup table `NOT_FOUND_MESSAGES: Record<'sandbox_not_found'|'path_not_found'|'ambiguous'|'legacy_fallback', (sbx: string, msg: string) => string>` and a single `classifyNotFound(e)` dispatcher (reusing `isPathNotFound`/`isSandboxNotFound` internally) that picks the key; collapses 4 branches → 1 dispatch + 1 lookup, and removes the duplicated sandbox-not-found string.]
- [LEGIBILITY | 33-99 | `toolErrorMessage` is one long if/else-if chain over ~12 error types (67 lines) | Not yet at the size where extraction pays for itself (each branch is a one-liner mapping type→text), but if more error types get added, convert to a `Map<Constructor, (e, ctx) => string>` iterated in priority order — makes the 429/402-before-generic-NotFoundError ordering explicit as data instead of implicit in if/else sequence.]

Well-commented, single-purpose translation module; the priority ordering (429/402 before generic) is explained in the header, which is good practice. No dead code, no TODO/FIXME.

## apps/api/src/scheduler.vsock.test.ts (101 lines)
health: clean

No structural findings. Good test hygiene: unit tests the pure helpers, then does a lightweight "source guard" grep-on-file-text (lines 78-95) to assert call sites are wired correctly without needing full integration coverage — a reasonable, explicit trade-off, not spaghetti. No TODO/FIXME markers.

## apps/web/app/docs/(guides)/[[...slug]]/page.tsx (99 lines)
health: ok

- [BOUNDARY | 27, 32, 38 | Three `as any` / `(page.data as any)` casts to reach `getOpenAPIPageProps`, `.toc`, and `.body` off `page.data`, whose real shape is presumably a discriminated union (MDX page vs OpenAPI virtual page) | Code-judo: define an explicit union type for `source.getPage()`'s return (`type PageData = { kind: 'mdx'; body: ComponentType; toc: TOC } | { kind: 'openapi'; getOpenAPIPageProps(): Props; toc: TOC }`) at the `source` module boundary and discriminate on `kind` instead of `'getOpenAPIPageProps' in page.data` duck-typing + three separate `any` casts. This removes all three casts and makes the OpenAPI-vs-MDX branch a real exhaustive switch instead of a structural-typing guess.]
- [LEGIBILITY | 21-22 | Two special-cased early returns for `/docs` root and `/docs/api` sit above the generic `source.getPage()` lookup, each returning a different bespoke component (`DocsIndex`, `ApiIndex`) | This is a reasonable, minimal routing dispatch for 3 cases; not spaghetti at this size, but if a 4th special virtual route appears, convert to a `slug → component` dispatch table before it becomes an if-chain.]

Clean small page component otherwise (generateStaticParams/generateMetadata are appropriately thin). No dead code, no TODO/FIXME markers.

## infra/ch/install.sh (99 lines)
health: messy

- [SPAGHETTI | 48-69 | Four-way nested if/elif/else fallback ladder for "how do we get a patched cloud-hypervisor binary" (build fresh → use cached-if-build-fails → use cached-if-no-podman → warn and use official) duplicates the same three install actions (`install -m0755 ... ; touch .ch-fork ; ok "..."`) three times with slightly different messages | Code-judo: extract a single `install_patched(path, msg)` helper function and reduce the ladder to a priority list of candidate sources evaluated in order: `for candidate in "freshly-built" "cached"; do try_install "$candidate" && break; done`, falling through to the warning only if both fail. Collapses 3 near-duplicate `install -m0755 .../cloud-hypervisor-patched ...; touch .ch-fork` blocks (lines 52-53, 57-58, 64-65) into one.]
- [BOUNDARY | 87-90 | Resolving the "real" virtiofsd binary path mixes `find` with a `command -v` fallback then an `[ -n ... ] && [ != ... ] || { error }` one-liner that reads as an inverted guard (the `||` after two `&&`-chained tests is confusing: it fires on either test failing OR the whole thing succeeding-but-short-circuited oddly for the empty-string case) | Rewrite as an explicit `if [ -z "$VFSD_REAL" ] || [ "$VFSD_REAL" = "${INSTALL_DIR}/virtiofsd" ]; then echo "[!] ..."; exit 2; fi` — same behavior, but legible without tracing De Morgan's law through nested `&&`/`||`.]
- [LEGIBILITY | 3-8, 42-47 | Two multi-paragraph comment blocks explain load-bearing version-pinning rationale (v51.1 vsock-boot regression, RX-stall patch) inline in the script rather than in a linked doc/runbook | Not urgent, but as this accumulates (this is the 2nd script in the batch with a "known limitation" essay — see scaleway.sh lines 13-17), consider a shared `infra/ch/KNOWN_ISSUES.md` these scripts point to by one-line reference, so the operational history doesn't have to be re-read on every script open.]

The nested fallback ladder (SPAGHETTI finding above) is the one real structural smell; rest of the script is a linear, well-commented install sequence. No TODO/FIXME markers beyond the intentional "Re-run infra/ch/build-patched-ch.sh" operator hints (not debt markers).
