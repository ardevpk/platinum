// Concurrent-lifecycle claim invariant — the property behind the fix for the
// real race where 4 concurrent POST /:id/start each passed a read-then-write
// check, quadruple-reserving capacity and enqueuing 4 host start-commands for
// one VM. The handlers now gate every transition on an atomic
//   UPDATE sandboxes SET state=… WHERE id=$ AND state IN (<valid>) RETURNING id
// so exactly one concurrent caller wins (200) and the rest 409.
//
// This is a Postgres-level guarantee, so it's tested against a real database:
// row-level write locks force the N concurrent UPDATEs to serialize, and only
// the first sees a matching `state` — the others find it already transitioned
// and match zero rows. We prove it on a throwaway table with the EXACT claim
// shape the handlers use (not the live `sandboxes` table — no prod data
// touched). Skipped when no DB is reachable (e.g. a dev box); runs for real on
// the control plane. Run: `bun test src/claim.concurrency.test.ts`.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';

const TABLE = `_pt_claim_test_${process.pid}`; // throwaway table — this proves a Postgres row-lock property, not app schema
let pg: ReturnType<typeof postgres> | null = null;

const N = 16; // concurrent claimers

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  pg = intPg(N);
  await pg.unsafe(`CREATE TABLE IF NOT EXISTS ${TABLE} (id text PRIMARY KEY, state text NOT NULL)`);
});
afterAll(async () => {
  if (pg) { await pg.unsafe(`DROP TABLE IF EXISTS ${TABLE}`); await pg.end(); }
});

// Fire N identical claims concurrently; return how many won a row.
async function raceClaims(id: string, fromStates: string[], toState: string): Promise<number> {
  const inList = fromStates.map((s) => `'${s}'`).join(',');
  const claims = Array.from({ length: N }, () =>
    pg!.unsafe(`UPDATE ${TABLE} SET state='${toState}' WHERE id='${id}' AND state IN (${inList}) RETURNING id`),
  );
  const results = await Promise.all(claims);
  return results.filter((r) => (r as unknown as any[]).length > 0).length;
}

dbTest('start-claim: N concurrent claims on a stopped row → exactly 1 winner', async () => {
  const id = 'race-start';
  await pg!.unsafe(`INSERT INTO ${TABLE}(id,state) VALUES('${id}','stopped') ON CONFLICT(id) DO UPDATE SET state='stopped'`);
  const winners = await raceClaims(id, ['stopped', 'archived'], 'starting');
  expect(winners).toBe(1);
  const [row] = await pg!.unsafe(`SELECT state FROM ${TABLE} WHERE id='${id}'`);
  expect((row as any).state).toBe('starting');
});

dbTest('stop-claim: N concurrent claims on a running row → exactly 1 winner', async () => {
  const id = 'race-stop';
  await pg!.unsafe(`INSERT INTO ${TABLE}(id,state) VALUES('${id}','running') ON CONFLICT(id) DO UPDATE SET state='running'`);
  const winners = await raceClaims(id, ['running'], 'stopping');
  expect(winners).toBe(1);
});

dbTest('claim on a row already mid-transition → 0 winners (caller 409s)', async () => {
  const id = 'race-inflight';
  await pg!.unsafe(`INSERT INTO ${TABLE}(id,state) VALUES('${id}','starting') ON CONFLICT(id) DO UPDATE SET state='starting'`);
  const winners = await raceClaims(id, ['stopped', 'archived'], 'starting');
  expect(winners).toBe(0);
});

dbTest('interleaved start vs stop on a running row → exactly one transition fires', async () => {
  const id = 'race-mixed';
  await pg!.unsafe(`INSERT INTO ${TABLE}(id,state) VALUES('${id}','running') ON CONFLICT(id) DO UPDATE SET state='running'`);
  // start-claim requires stopped/archived → must lose; stop-claim requires running → wins once.
  const [starts, stops] = await Promise.all([
    raceClaims(id, ['stopped', 'archived'], 'starting'),
    raceClaims(id, ['running'], 'stopping'),
  ]);
  expect(starts).toBe(0);
  expect(stops).toBe(1);
});
