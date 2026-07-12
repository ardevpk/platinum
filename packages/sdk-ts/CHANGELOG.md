# @platinum-dev/sdk changelog

## 0.3.0

### Fixed
- Published types compile again under strict consumers: `dist/generated/schema.d.ts`
  ships, relative specifiers carry explicit extensions, no `Buffer` in public types.
- `require()` works (CJS entry `dist/index.cjs` + `dist/index.d.cts` for
  node16/nodenext TypeScript consumers).
- `ExecResult.stdout`/`stderr` are always strings (the agent omits empty fields on
  the wire; they could arrive `undefined` despite the type).
- `runCode` honors `timeoutMs` on the HTTP request (long runs no longer abort at the
  60 s client default).
- `Template.build()` accepts a real `Platinum` instance (it read a nonexistent `.url`
  and fetched `undefined/v1/templates/from-spec`); build logs are now fetched from
  the template detail endpoint.
- `waitRunning({ timeoutMs: 0 })` no longer throws a `TypeError`.
- Runtimes without `process` no longer end up with an empty `apiUrl`.
- `PT_TOKEN` env fallback actually works (the README documented it; the client sent
  `Bearer undefined`).
- Response types match the live wire shapes (`ForkResult.forked_from`, numeric
  `files.stat` mode, full state union incl. `restoring`/`archiving`/`unarchiving`,
  `ShareInfo.max_put_bytes`, …).

### Changed (behavior)
- All failures are now typed: HTTP errors throw `PlatinumError` subclasses
  (`NotFoundError`, `ConflictError`, `RateLimitError`, …) and transport failures
  throw `PlatinumTimeoutError`/`PlatinumConnectionError` instead of raw
  `AbortError`/`TypeError`. `catch (e instanceof PlatinumError)` still catches
  everything.
- `Template.build()` raises `PlatinumTimeoutError` when `wait_ms` expires instead of
  silently returning `{state:'building'}` (the build continues server-side).
- `runCode` omits `lang` unless set, so the sandbox's create-time `language` applies
  (previously always ran python).
- `exec` accepts a plain string command in addition to argv.
- `snapshot()` takes the real API options (`scrub_env`/`clear_tmp`/`clear_ssh_keys`);
  the previous `name` option was silently ignored by the server.

### Added
- Lifecycle: `sandboxes.connect`, `stop`/`start` (server-side wait), `kill`,
  `resize`, `clone`, `listSnapshots`/`deleteSnapshot`, `restore`,
  `restoreFromBackup`, `waitState`.
- Files: `exists`, `find`, `grep`, `replace`, `watch` (async iterator over SSE),
  `delete(recurse)`, per-call timeouts.
- Networking: `expose(port, {public, ttlSeconds})`, `revokeExposeToken`,
  `setEgressPolicy`, `addSshKeys`.
- Observability: `metrics()`, `usage()`.
- Platform: `webhooks.*`, `volumes.*`, `templates.get/delete`,
  `sandboxes.iterate()` auto-pagination.
- Offline unit suite (mocked fetch); live e2e gated behind `PT_E2E=1`.

## 0.2.0

Initial npm release.
