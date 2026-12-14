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
