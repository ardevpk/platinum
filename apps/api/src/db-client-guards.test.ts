// FAA regression guard (2026-06-18 bring-up incident). The prod DB runs behind
// PlanetScale's PgBouncer *transaction* pooler, which only tracks a fixed set of
// libpq startup parameters and REJECTS any other GUC sent in the connection
// startup packet ("unsupported startup parameter: X"). That failure mode is
// nasty: it fails EVERY pooled connection, yet the CP still binds :3000 and only
// logs a non-fatal leader tick error — i.e. it silently runs as a DB-less
// follower (no reconciler / GC / host-probe / billing). `statement_timeout` lived
// in db/client.ts's connection{} block and caused exactly this on first contact
// with a real pooler (dev used local Postgres, so it was never exercised).
//
// This source-level guard (the panels-style assertion — see admin-ui-guards.test.ts)
// fails CI if db/client.ts ever again sends a pooler-incompatible startup param or
// drops prepare:false. Per-session GUCs like statement_timeout must be set
// server-side (ALTER ROLE/DATABASE … SET …), not as connection parameters.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'db/client.ts'), 'utf8');

// PgBouncer's hardcoded tracked startup parameters — the only ones safe to send
// in the startup packet through a transaction pooler. `options` is included
// because some setups route GUCs through it, but anything else (statement_timeout,
// search_path, lock_timeout, idle_in_transaction_session_timeout, …) is rejected.
const POOLER_SAFE = new Set([
  'application_name',
  'client_encoding',
  'datestyle',
  'timezone',
  'standard_conforming_strings',
  'extra_float_digits',
  'options',
]);

test('db/client.ts sends only PgBouncer-tracked startup parameters', () => {
  // Pull EVERY `connection: { ... }` object literal passed to postgres(). There
  // is more than one client now (the request pool and the reserved control-loop
  // pool), and a guard that only checked the first would let the second drift
  // back into the incident.
  const blocks = [...SRC.matchAll(/connection:\s*\{([\s\S]*?)\}\s*as any/g)];
  expect(blocks.length, 'db/client.ts must pass a connection:{} block to postgres()').toBeGreaterThan(0);
  for (const m of blocks) {
    const body = m[1];
    // keys = identifiers that appear as `<key>:` (skip comment lines).
    const keys = body
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .flatMap((l) => [...l.matchAll(/(?:^|,|\{)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g)].map((x) => x[1]));
    expect(keys.length, 'no keys parsed from connection{} — check the regex/format').toBeGreaterThan(0);
    for (const k of keys) {
      expect(
        POOLER_SAFE.has(k),
        `db/client.ts connection.${k} is NOT a PgBouncer-tracked startup parameter — the prod ` +
          `transaction pooler will reject it ("unsupported startup parameter: ${k}"), failing every ` +
          `pooled connection and silently degrading the CP to a DB-less follower. Set ${k} server-side ` +
          `via ALTER ROLE/DATABASE … SET ${k} instead of passing it as a connection parameter.`,
      ).toBe(true);
    }
  }
});

test('db/client.ts keeps a reserved control-loop pool the request path cannot starve', () => {
  expect(
    /export const sqlControl = postgres\(/.test(SRC) && /export const dbControl = drizzle\(sqlControl/.test(SRC),
    'db/client.ts must export sqlControl/dbControl — the timer-driven control loops (reconciler, ' +
      'leader lease, host probe) need connections that a request flood cannot queue behind, or a ' +
      'flood delays heartbeat processing until hosts are marked lost.',
  ).toBe(true);
  expect(
    /application_name: `platinum-cp-ctl-\$\{process\.pid\}`/.test(SRC),
    'the control pool must carry its own application_name so pg_stat_activity shows the split.',
  ).toBe(true);
});

test('db/client.ts keeps prepare:false (the pooler cannot reuse prepared statements)', () => {
  expect(
    /prepare:\s*false/.test(SRC),
    'db/client.ts must set prepare:false — PgBouncer transaction pooling cannot reuse server-side ' +
      'prepared statements across checkouts, so postgres-js default prepared protocol errors mid-query.',
  ).toBe(true);
});

test('db/client.ts exposes a fail-loud boot preflight', () => {
  expect(
    /export async function preflightDB/.test(SRC),
    'db/client.ts must export preflightDB() — the boot gate that crashes the CP loud when the DB is ' +
      'unreachable/misconfigured, instead of silently binding :3000 as a DB-less follower.',
  ).toBe(true);
});
