// Fence for the "template stuck building forever" host-loss fix (2026-07-23).
// ROOT CAUSE: a template.build_* host_command is enqueued to ONE specific
// host (pickBuildHost, api/templates.ts). If that host goes state='lost'
// before it ever claims the command, the command sits status='pending'
// forever with sandbox_id NULL — and nothing else in reconciler.ts reaps it:
//   - §3 "orphan host_commands" and §3.2 "ghost host_commands" both require
//     sandbox_id IS NOT NULL (a build command's is always NULL).
//   - §1.5 host-loss auto-failover only reschedules rows in `sandboxes`.
//   - §3.15 the wedge-guard can only fire once the underlying host_command
//     has ALREADY gone terminal — a stuck-'pending' row never does.
// reconcileWedgedTemplateBuilds is the symmetric fix for host_commands. These
// are source-introspection assertions on the invariants that make the
// guarantee hold (see reconciler.buildhostloss.int.test.ts for the real-DB
// behavioral tests).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
const TPL_SRC = readFileSync(join(import.meta.dir, 'api/templates.ts'), 'utf8');

const REAPER = (() => {
  const start = SRC.indexOf('export async function reconcileWedgedTemplateBuilds');
  expect(start, 'reconcileWedgedTemplateBuilds must exist').toBeGreaterThan(-1);
  const end = SRC.indexOf('\n}', start);
  return SRC.slice(start, end);
})();

test('the reaper runs every reconcile cycle', () => {
  expect(SRC.includes('await reconcileWedgedTemplateBuilds()'),
    'reconcileWedgedTemplateBuilds must be called from the reconcile cycle').toBe(true);
});

test('candidates are build commands with NULL sandbox_id targeting a still-building template', () => {
  expect(REAPER.includes("op LIKE 'template.build_%'"),
    'must match every template.build_* op via LIKE').toBe(true);
  expect(REAPER.includes('hc.sandbox_id IS NULL'),
    'a build command never has a sandbox_id — states why §3/§3.2 can never reap it').toBe(true);
  expect(/status IN \('pending',\s*'in_progress'\)/.test(REAPER),
    'must consider only live (pending/in_progress) commands').toBe(true);
  expect(/t\.state\s*=\s*'building'/.test(REAPER),
    "must only act on templates still in state='building' (excludes a template already flipped e.g. by /cancel)").toBe(true);
});

test('gates strictly on hosts.state=\'lost\' past the SAME grace period §1.5 uses — no new/shorter timeout', () => {
  expect(/h\.state\s*=\s*'lost'/.test(REAPER),
    "must gate on hosts.state='lost', never a softer/faster signal").toBe(true);
  expect(REAPER.includes('HOST_LOST_GRACE_MS'),
    'must reuse the shared HOST_LOST_GRACE_MS constant').toBe(true);
  // HOST_LOST_GRACE_MS must be declared exactly ONCE, at module scope (not
  // re-declared locally inside cycle() or inside this reaper) — one named
  // constant shared by both host-loss reapers, so they can never drift apart.
  const decls = SRC.match(/const HOST_LOST_GRACE_MS\s*=/g) ?? [];
  expect(decls.length, 'HOST_LOST_GRACE_MS must be declared exactly once (shared, not duplicated)').toBe(1);
  const declIdx = SRC.indexOf('const HOST_LOST_GRACE_MS =');
  const cycleIdx = SRC.indexOf('async function cycle(');
  expect(declIdx, 'HOST_LOST_GRACE_MS must exist').toBeGreaterThan(-1);
  expect(declIdx < cycleIdx, 'must be hoisted to module scope, above cycle()').toBe(true);
});

test('region-scoped so a foreign-region CP never reaps another region\'s build host', () => {
  expect(REAPER.includes('regionScope'),
    "must region-scope the lost host so a foreign-region CP can't act on it").toBe(true);
});

test('claims the stuck command via a conditional atomic UPDATE (idempotent under concurrent reconcilers)', () => {
  expect(/UPDATE \$\{hostCommands\}[\s\S]*?SET status = 'failed'/.test(REAPER),
    'must terminalize the stuck command to failed as the claim step').toBe(true);
  expect(/WHERE id = \$\{row\.cmd_id\} AND status IN \('pending', 'in_progress'\)/.test(REAPER),
    'the claim UPDATE must re-check status in its WHERE — a concurrent claim affects 0 rows and is skipped').toBe(true);
  expect(/if \(!\(claimed as any\[\]\)\.length\) continue/.test(REAPER),
    'a lost claim race must be skipped, never double-processed').toBe(true);
});

test('prefers RE-ENQUEUE over failing outright, via the shared pickHealthyBuildHost selector', () => {
  expect(REAPER.includes('pickHealthyBuildHost'),
    'must reuse api/templates.ts\'s pickHealthyBuildHost (same selection query as the HTTP build endpoints)').toBe(true);
  expect(TPL_SRC.includes('export async function pickHealthyBuildHost'),
    'pickHealthyBuildHost must be exported from api/templates.ts for the reconciler to import').toBe(true);
  // pickBuildHost (the HTTP path) must delegate to the SAME helper, not keep a
  // second, driftable copy of the host-selection SQL.
  const pickBuildHostIdx = TPL_SRC.indexOf('async function pickBuildHost');
  const pickBuildHostBody = TPL_SRC.slice(pickBuildHostIdx, TPL_SRC.indexOf('\n}', pickBuildHostIdx));
  expect(pickBuildHostBody.includes('await pickHealthyBuildHost('),
    'pickBuildHost must call pickHealthyBuildHost rather than duplicating the SQL').toBe(true);
});

test('moves the templates.host_id pin to the new host atomically with the re-enqueue', () => {
  expect(/UPDATE templates SET host_id = \$\{host\.id\}/.test(REAPER),
    'the rootfs is host-local — the pin MUST move to wherever the retry actually runs').toBe(true);
  expect(REAPER.includes("WHERE id = ${templateId} AND state = 'building'"),
    'the host_id move must be guarded on state=\'building\' so a template that raced to another state is never resurrected').toBe(true);
  expect(REAPER.includes('db.transaction'),
    'the host_id move + re-enqueue must be atomic (single transaction)').toBe(true);
});

test('only fails the template when no host is free OR the retry budget is exhausted', () => {
  expect(REAPER.includes("state = 'failed'"),
    'must be able to terminalize the template to failed').toBe(true);
  expect(REAPER.includes("WHERE id = ${templateId} AND state = 'building'\n        RETURNING id"),
    'the fail-terminal UPDATE must also guard on state=\'building\'').toBe(true);
});

test('the retry budget is SEPARATE from — and never mutates — the host_command attempts/max_attempts contract', () => {
  // hostCommandPolicy.ts deliberately sets template.build_* maxAttempts:1 so a
  // CONTENT failure (the build ran and failed) stays terminal. This reaper must
  // never bump attempts/max_attempts on the stuck command, and must not
  // re-enqueue by flipping status back to pending on the SAME row (that would
  // silently reuse — and so respect/exhaust — the content-failure budget).
  expect(REAPER.includes('BUILD_HOST_LOSS_EXTRA_ATTEMPTS'),
    'must gate retries on its OWN, separate budget constant').toBe(true);
  expect(SRC.includes('PT_BUILD_HOST_LOSS_MAX_ATTEMPTS'),
    'the separate budget must be configurable').toBe(true);
  expect(/\.attempts\s*=\s*\.*attempts\s*\+\s*1/.test(REAPER),
    'must NOT bump the stuck command\'s own attempts column').toBe(false);
  expect(/max_attempts/.test(REAPER),
    'must never touch max_attempts either').toBe(false);
  expect(REAPER.includes('enqueueHostCommand('),
    'a retry must mint a BRAND NEW host_command (fresh id, attempts=0), not resurrect the old one').toBe(true);
});

test('counts attempt history from host_commands directly — no new schema column needed', () => {
  expect(/SELECT count\(\*\)::int AS n FROM \$\{hostCommands\}/.test(REAPER),
    'attempt budget must be derived from existing host_commands rows for this templateId').toBe(true);
  expect(REAPER.includes("payload->>'templateId'"),
    'the attempt count must be scoped to this template only').toBe(true);
});

test('records operator-visible host_events for both outcomes', () => {
  expect(REAPER.includes("kind: 'template_build_host_lost_retry'"),
    'a successful re-enqueue must be a distinct, visible event').toBe(true);
  expect(REAPER.includes("kind: 'template_build_host_lost'"),
    'a terminal failure must be a distinct, visible event').toBe(true);
});

test('a late duplicate completion from the old host is a safe no-op (finished_at guard already exists in hosts.ts)', () => {
  const HOSTS_SRC = readFileSync(join(import.meta.dir, 'api/hosts.ts'), 'utf8');
  expect(HOSTS_SRC.includes('if (origCmd?.finishedAt)'),
    '/commands/complete must already short-circuit on a finished command — the claim step above relies on this').toBe(true);
});
