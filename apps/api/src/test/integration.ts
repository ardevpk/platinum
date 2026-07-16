// Integration-test harness for tests that hit a REAL Postgres.
//
// When a database is reachable the `*.int.test.ts` suites run against it; when
// it isn't, they warn and skip — no throw, on CI or locally. So `bun test` works
// on a laptop with no Postgres, and a transient DB blip never turns the suite red
// on its own.
//
//   • DB reachable          → integration tests run.
//   • DB unreachable         → warn once, skip (returns DB_READY=false).
//   • PT_SKIP_INT_TESTS=1    → explicit opt-out everywhere (skip without probing).
//
// This does NOT create a CI false-green: the `api-int` job in
// .github/workflows/tests.yml runs `bun run db:migrate` against its postgres:16
// service BEFORE these tests, so an unreachable/misconfigured DB fails the migrate
// step and reds the job there — the DB-up guarantee lives at the job level, not in
// this harness. Locally, point DATABASE_URL at a migrated dev DB (or run
// `bun run db:migrate`). Integration files are named `*.int.test.ts` and own their
// fixtures via ./factories — no test reads ambient rows.

import { test } from 'bun:test';
import postgres from 'postgres';
import { url } from '../db/client';

const OPT_OUT = process.env.PT_SKIP_INT_TESTS === '1';

const redact = (u: string) => u.replace(/:\/\/[^@]*@/, '://***@');

/** True when a real Postgres answered `SELECT 1`. Resolved once at load. */
export const DB_READY: boolean = await (async () => {
  if (OPT_OUT) return false;
  try {
    const p = postgres(url, { max: 1, connect_timeout: 5, idle_timeout: 1 });
    await p`SELECT 1`;
    await p.end();
    return true;
  } catch {
    console.warn(
      `[integration] integration DB unreachable at ${redact(url)} — skipping ` +
        '(start Postgres and `bun run db:migrate`, or set PT_SKIP_INT_TESTS=1)',
    );
    return false;
  }
})();

/** A fresh max-pooled client for a suite. Remember to `.end()` in afterAll. */
export const intPg = (max = 4) => postgres(url, { max, connect_timeout: 5 });

/**
 * Use in place of `test` in `*.int.test.ts` files. Runs when a DB is reachable;
 * warns and skips when it isn't (see DB_READY above).
 */
export const dbTest = (name: string, fn: () => void | Promise<void>) => test.skipIf(!DB_READY)(name, fn);
