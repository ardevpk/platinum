// Integration-test harness for tests that hit a REAL Postgres.
//
// The contract, in one rule: an integration DB is a hard precondition, never a
// silent skip. A `skipIf(!dbReachable)` test is a landmine — it goes green when
// the DB is simply absent, so a gate that's supposed to prove billing/credits/
// scheduler behavior can pass having proven nothing (and hide a service that
// failed to come up in CI). Instead:
//
//   • In CI (process.env.CI set) an unreachable DB is a THROW at load — the file
//     fails loudly, the suite goes red, no false green.
//   • Locally, an unreachable DB warns and skips, so `bun test` still runs the
//     unit suite on a laptop with no Postgres. The ONLY deliberate skip.
//   • Set PT_SKIP_INT_TESTS=1 to opt out explicitly everywhere (e.g. a CI job
//     that intentionally runs unit-only).
//
// CI provides a migrated postgres:16 service (see .github/workflows/tests.yml,
// the `api-int` job); locally, point DATABASE_URL at a migrated dev DB, or run
// `bun run db:migrate` against one. Integration files are named `*.int.test.ts`
// and own their fixtures via ./factories — no test reads ambient rows.

import { test } from 'bun:test';
import postgres from 'postgres';
import { url } from '../db/client';

const OPT_OUT = process.env.PT_SKIP_INT_TESTS === '1';
const IS_CI = !!process.env.CI;

const redact = (u: string) => u.replace(/:\/\/[^@]*@/, '://***@');

/** True when a real Postgres answered `SELECT 1`. Resolved once at load. */
export const DB_READY: boolean = await (async () => {
  if (OPT_OUT) return false;
  try {
    const p = postgres(url, { max: 1, connect_timeout: 5, idle_timeout: 1 });
    await p`SELECT 1`;
    await p.end();
    return true;
  } catch (e) {
    const hint = `integration DB unreachable at ${redact(url)} — start Postgres and \`bun run db:migrate\`, or set PT_SKIP_INT_TESTS=1 to skip`;
    if (IS_CI) throw new Error(`[integration] ${hint}\n  cause: ${(e as Error).message}`);
    console.warn(`[integration] ${hint} — skipping locally`);
    return false;
  }
})();

/** A fresh max-pooled client for a suite. Remember to `.end()` in afterAll. */
export const intPg = (max = 4) => postgres(url, { max, connect_timeout: 5 });

/**
 * Use in place of `test` in `*.int.test.ts` files. Runs when a DB is present;
 * the only skip is the deliberate local/opt-out case above — in CI the harness
 * has already thrown if the DB was missing, so this never silently no-ops there.
 */
export const dbTest = (name: string, fn: () => void | Promise<void>) => test.skipIf(!DB_READY)(name, fn);
