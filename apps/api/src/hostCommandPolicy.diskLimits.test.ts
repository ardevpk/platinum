// Every command that brings a sandbox's VM up carries `diskLimits` when, and
// only when, the sandbox's org has its own vmDiskMBps / vmDiskIOPS
// (orgDiskLimits). Every other payload, and every payload of an org without
// the setting, is what it was. While no org has the setting, nothing extra is
// read; the org comes from the payload when it names one (create,
// restore_clone), else from one read of the sandbox row.
import { test, expect, mock } from 'bun:test';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest } = await import('./config');

function fakeTx(orgOf: Record<string, string> = {}) {
  const executed: string[] = [];
  const inserted: any[] = [];
  const tx: any = {
    execute: async (q: any) => {
      const text = (q?.queryChunks ?? []).map((c: any) => (Array.isArray(c?.value) ? c.value.join('') : '')).join(' ');
      executed.push(text.includes('org_id') ? 'org' : 'replay');
      if (text.includes('org_id')) {
        const id = (q.queryChunks as any[]).find((c) => typeof c === 'string') as string | undefined;
        return [{ orgId: (id && orgOf[id]) || null }];
      }
      return [{ metadata: {}, secretPolicyV: 0, hasLiveSecrets: false, hasVolMounts: false }];
    },
    insert: () => ({ values: async (v: any) => { inserted.push(v); } }),
  };
  return { tx, executed, inserted };
}

const known = { metadata: {}, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 3 };
const cmd = (op: string, sandboxId: string, payload: Record<string, unknown>) =>
  ({ hostId: 'host_a', sandboxId, op, visibilityTimeoutS: 180, payload: { sandboxId, ...payload }, replayKnown: known, ...(op === 'sandbox.delete' ? { destroys: 'user-delete' } : {}) }) as any;

const FAST = { org_fast: { vmDiskMBps: 2000, vmDiskIOPS: 50000 }, org_mbps: { vmDiskMBps: 900 } };

test('create and restore_clone of an org with the setting carry its numbers, with no extra read', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  for (const op of ['sandbox.create', 'sandbox.restore_clone']) {
    const { tx, executed, inserted } = fakeTx();
    await enqueueHostCommand(cmd(op, 'sbx_1', { orgId: 'org_fast', cpu: 2, ramMb: 8192 }), tx);
    expect(inserted[0].payload.diskLimits).toEqual({ mbps: 2000, iops: 50000 });
    expect(executed).toEqual([]);
  }
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_2', { orgId: 'org_mbps' }), tx);
  expect(inserted[0].payload.diskLimits).toEqual({ mbps: 900 });
  __setConfigValueForTest('limits.org_overrides', {});
});

test('an org without the setting: the payload is exactly what it was', async () => {
  const run = async () => {
    const { tx, inserted } = fakeTx();
    await enqueueHostCommand(cmd('sandbox.create', 'sbx_3', { orgId: 'org_plain', cpu: 1 }), tx);
    return inserted[0].payload;
  };
  __setConfigValueForTest('limits.org_overrides', {});
  const before = await run();
  __setConfigValueForTest('limits.org_overrides', FAST);
  const after = await run();
  expect(after).toEqual(before);
  expect('diskLimits' in after).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('start, resume, restore, clone, resize and restore-from-backup read the org once per sandbox', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  for (const [i, op] of ['sandbox.start', 'sandbox.resume', 'sandbox.restore', 'sandbox.clone', 'sandbox.resize_boot', 'sandbox.restore_from_backup'].entries()) {
    const id = `sbx_boot_${i}`;
    const { tx, executed, inserted } = fakeTx({ [id]: 'org_fast' });
    await enqueueHostCommand(cmd(op, id, {}), tx);
    expect(inserted[0].payload.diskLimits).toEqual({ mbps: 2000, iops: 50000 });
    expect(executed.filter((e) => e === 'org').length).toBe(1);
    const again = fakeTx({ [id]: 'org_fast' });
    await enqueueHostCommand(cmd(op, id, {}), again.tx);
    expect(again.inserted[0].payload.diskLimits).toEqual({ mbps: 2000, iops: 50000 });
    expect(again.executed.filter((e) => e === 'org').length).toBe(0);
  }
  const { tx, inserted } = fakeTx({ sbx_plain_start: 'org_plain' });
  await enqueueHostCommand(cmd('sandbox.start', 'sbx_plain_start', {}), tx);
  expect('diskLimits' in inserted[0].payload).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('no other op carries it, and with no org using the setting nothing is read', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  for (const op of ['sandbox.stop', 'sandbox.exec', 'sandbox.snapshot', 'sandbox.archive', 'sandbox.unarchive', 'sandbox.delete', 'sandbox.grow_disk']) {
    const { tx, executed, inserted } = fakeTx({ sbx_x: 'org_fast' });
    await enqueueHostCommand(cmd(op, 'sbx_x', { orgId: 'org_fast' }), tx);
    expect('diskLimits' in inserted[0].payload).toBe(false);
    expect(executed.includes('org')).toBe(false);
  }
  __setConfigValueForTest('limits.org_overrides', { org_other: { inflight: 3 } });
  const { tx, executed, inserted } = fakeTx({ sbx_y: 'org_fast' });
  await enqueueHostCommand(cmd('sandbox.start', 'sbx_y', {}), tx);
  expect(executed.includes('org')).toBe(false);
  expect('diskLimits' in inserted[0].payload).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('a retry that copies an older payload follows the org\'s current setting', async () => {
  __setConfigValueForTest('limits.org_overrides', {});
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_r', { orgId: 'org_fast', diskLimits: { mbps: 2000 } }), tx);
  expect('diskLimits' in inserted[0].payload).toBe(false);
});
