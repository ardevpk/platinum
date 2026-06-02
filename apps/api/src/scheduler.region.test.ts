// Guards the array-binding bug that 500'd every region-scoped create
// ("cannot cast type record to text[]", 2026-06-03): the scheduler interpolated
// a raw JS array as `${datacenters}::text[]`, which drizzle renders as a record
// `($1,$2)` — the cast then fails. Fix: ANY(ARRAY[...]::text[]) via sql.join.
//
// Two guards: (1) source — the scheduler must NOT reintroduce the raw-array
// cast (catches a revert; runs everywhere). (2) behavior — the correct binding
// actually executes against Postgres and matches (DB-gated; runs on the CP/CI).
// Run: `bun test src/scheduler.region.test.ts`.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { url } from './db/client';

const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');

test('scheduler does not interpolate a raw JS array into ::text[] (the record-cast 500)', () => {
  // The buggy form. drizzle renders ${jsArray} as a record, so ::text[] fails.
  expect(/\$\{datacenters\}::text\[\]/.test(SRC), 'datacenters: use ANY(ARRAY[...]::text[]) not ${datacenters}::text[]').toBe(false);
  expect(/\$\{exclude\}::text\[\]/.test(SRC), 'exclude: use ALL(ARRAY[...]::text[]) not ${exclude}::text[]').toBe(false);
  // And the correct construction is present.
  expect(SRC.includes('ANY(ARRAY['), 'scheduler must build region membership via ANY(ARRAY[...]) + sql.join').toBe(true);
});

const DB_OK = await (async () => {
  try { const p = postgres(url, { max: 1, connect_timeout: 3, idle_timeout: 1 }); await p`SELECT 1`; await p.end(); return true; }
  catch { return false; }
})();
if (!DB_OK) console.warn('[scheduler.region.test] no DB — skipping behavioral check (runs on CP)');

test.skipIf(!DB_OK)('region = ANY(ARRAY[...]::text[]) binds + matches against real Postgres', async () => {
  const pg = postgres(url, { max: 2, connect_timeout: 5 });
  const db = drizzle(pg);
  const T = `_pt_sched_rgn_${process.pid}`;
  try {
    await pg.unsafe(`CREATE TABLE ${T} (id text, region text)`);
    await pg.unsafe(`INSERT INTO ${T} VALUES ('h1','fr-par'),('h2','waw-3'),('h3','us-east')`);
    const dcs = ['fr-par', 'waw-3'];
    // EXACT construction the scheduler uses.
    const arr = sql`ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[]`;
    const rows = (await db.execute(sql`SELECT id FROM ${sql.identifier(T)} WHERE region = ANY(${arr}) ORDER BY id`)) as any[];
    expect(rows.map((r) => r.id)).toEqual(['h1', 'h2']);   // fr-par + waw-3, not us-east
    // The broken form must throw (documents WHY we use ARRAY[...]).
    let threw = false;
    try { await db.execute(sql`SELECT id FROM ${sql.identifier(T)} WHERE region = ANY(${dcs}::text[])`); }
    catch { threw = true; }
    expect(threw, 'raw ${jsArray}::text[] should throw the record-cast error').toBe(true);
  } finally {
    await pg.unsafe(`DROP TABLE IF EXISTS ${T}`).catch(() => {});
    await pg.end();
  }
});
