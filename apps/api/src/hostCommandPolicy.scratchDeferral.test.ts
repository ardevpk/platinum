import { test, expect, mock } from 'bun:test';
mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand, policyFor } = await import('./hostCommandPolicy');
const { __setConfigValueForTest, cfgBool, K } = await import('./config');

test('all delete enqueues carry the default-off scratch deferral switch, overriding copied payloads', async () => {
  expect(cfgBool(K.DELETE_SCRATCH_BUSY_DEFERRED)).toBe(false);
  try {
    for (const enabled of [false, true, false]) {
      __setConfigValueForTest(K.DELETE_SCRATCH_BUSY_DEFERRED, enabled);
      for (const sandboxId of ['sbx_SYNTHETICA', 'sbx_SYNTHETICB']) {
        let inserted: any;
        const tx = { insert: () => ({ values: async (v: any) => { inserted = v; } }), execute: async () => { throw new Error('delete enqueue must not read sandbox'); } };
        await enqueueHostCommand({ hostId: 'host_synthetic', op: 'sandbox.delete', destroys: 'user-delete-sandbox', payload: { sandboxId, deferScratchBusy: !enabled } }, tx);
        expect(inserted.payload).toEqual({ sandboxId, deferScratchBusy: enabled });
      }
    }
  } finally { __setConfigValueForTest(K.DELETE_SCRATCH_BUSY_DEFERRED, false); }
});

test('normalized delete deferral changes severity, not retry eligibility', async () => {
  const { isDeferredDeleteFailure, isBenignCommandFailure } = await import('./buildRetry');
  const msg = 'sandbox.delete deferred: another command is still executing on sbx_SYNTHETIC — refusing to remove its on-disk state underneath a live operation';
  expect(isDeferredDeleteFailure('sandbox.delete', msg)).toBe(true);
  expect(isBenignCommandFailure('sandbox.delete', msg)).toBe(false);
  expect(policyFor('sandbox.delete').maxAttempts).toBe(2);
  expect(isDeferredDeleteFailure('sandbox.exec', msg)).toBe(false);
  expect(isDeferredDeleteFailure('sandbox.delete', 'sandbox.delete deferred: mkdir scratch-trash: permission denied')).toBe(false);
});

test('public DELETE admission INSERT keeps authoritative identity and the policy flag, never arbitrary caller fields', async () => {
  const { enqueueDeleteWithTombstone } = await import('./hostCommandPolicy');
  const { sql } = await import('drizzle-orm');
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  try {
    for (const enabled of [false, true, false]) {
      __setConfigValueForTest(K.DELETE_SCRATCH_BUSY_DEFERRED, enabled);
      let inserted: any;
      const tx = { send: async (queries: any[]) => {
        expect(queries).toHaveLength(3);
        inserted = dialect.sqlToQuery(queries[2]);
        return [[{ admitted: true }], [{ host_id: 'host_synthetic' }], []];
      } } as any;
      await enqueueDeleteWithTombstone({ destroys: 'user-delete-sandbox', sandboxId: 'sbx_REAL', op: 'sandbox.delete',
        admission: sql`SELECT true`, payload: { sandboxId: 'sbx_WRONG', vsockCid: 999, deferScratchBusy: !enabled, untrusted: 'never-forward' },
      }, tx, sql`UPDATE sandboxes SET deleted_at = now() WHERE id = ${'sbx_REAL'}`);
      expect(inserted.sql).toContain("'sandboxId', s.id, 'vsockCid', s.vsock_cid");
      expect(inserted.sql).toContain("'deferScratchBusy'");
      expect(inserted.params.filter((v: any) => typeof v === 'boolean')).toEqual([enabled]);
      expect(inserted.params).not.toContain('sbx_WRONG');
      expect(inserted.params).not.toContain(999);
      expect(inserted.sql).not.toContain('untrusted');
    }
  } finally { __setConfigValueForTest(K.DELETE_SCRATCH_BUSY_DEFERRED, false); }
});
