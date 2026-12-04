// The compat idle sweep's decisions (idleEnd.ts endIdle / endIdleSessions), with the database
// and the browsers service faked at its deps: the claim and its re-checks, which idle Kernel and
// Anchor sessions are saved before they end, and that every claimed one ends whether or not its
// save worked, unless a client came back. The SQL runs against real Postgres in idleEnd.int.test.ts.

import { describe, expect, test } from 'bun:test';
import { BrowserError } from '../../browsers/service';
import { BOOK } from './core/mapping';
import { endIdle, endIdleSessions, idleEndReason, type IdleDeps, type IdleRow } from './idleEnd';

function deps(rows: IdleRow[], over: Partial<IdleDeps> & { checks?: boolean[] } = {}) {
  const ops: string[] = [];
  const checks = [...(over.checks ?? [])];
  const d: IdleDeps = {
    rows: async () => rows,
    claim: async (r) => { ops.push(`claim ${r.id}`); return { mark: 1000, state: r.state }; },
    stillIdle: async (r) => { ops.push(`check ${r.id}`); return checks.length ? checks.shift()! : true; },
    release: async (r) => { ops.push(`release ${r.id}`); },
    save: async (auth, id, pid) => { ops.push(`save ${auth.orgId} ${id} ${pid}`); },
    remove: async (auth, id) => { ops.push(`delete ${auth.orgId} ${id}`); },
    record: async (r) => { ops.push(`record ${r.id}`); return true; },
    tried: async (r) => { ops.push(`tried ${r.id}`); },
    ...over,
  };
  return { d, ops };
}

const row = (id: string, meta: Record<string, string>, state = 'running'): IdleRow => ({
  id, org_id: 'org_1', sandbox_id: `sbx_${id}`, state, metadata: { [BOOK.vendor]: 'kernel', [BOOK.idleEnd]: '1', ...meta },
});
const RELEASE = { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'release' };

describe('endIdle', () => {
  test('a session this layer saves at its release: claimed, re-checked, saved while Chromium runs, re-checked, deleted', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_A', RELEASE), d)).toEqual({ id: 'brw_A', ended: true, saved: 'saved' });
    expect(ops).toEqual(['claim brw_A', 'check brw_A', 'save org_1 brw_A bpf_P', 'check brw_A', 'delete org_1 brw_A', 'record brw_A']);
  });

  test('a session the native API saves at every stop, or one with no profile: claimed, re-checked, deleted', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_N', { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'native' }), d)).toEqual({ id: 'brw_N', ended: true, saved: 'native' });
    expect(await endIdle(row('brw_0', {}, 'stopped'), d)).toEqual({ id: 'brw_0', ended: true, saved: 'none' });
    expect(ops).toEqual(['claim brw_N', 'check brw_N', 'delete org_1 brw_N', 'record brw_N', 'claim brw_0', 'check brw_0', 'delete org_1 brw_0', 'record brw_0']);
  });

  test('not claimed (another pass, its owner, or a client got there first): nothing is done', async () => {
    const { d, ops } = deps([], { claim: async () => null });
    expect(await endIdle(row('brw_X', RELEASE), d)).toMatchObject({ ended: false, skipped: 'not_claimed' });
    expect(ops).toEqual([]);
  });

  test('a client back before the save: no save, no delete, the mark given back', async () => {
    const { d, ops } = deps([], { checks: [false] });
    expect(await endIdle(row('brw_B', RELEASE), d)).toMatchObject({ ended: false, skipped: 'active_again', saved: 'not_saved' });
    expect(ops).toEqual(['claim brw_B', 'check brw_B', 'release brw_B']);
  });

  test('a client back during the save: saved, but not deleted', async () => {
    const { d, ops } = deps([], { checks: [true, false] });
    expect(await endIdle(row('brw_D', RELEASE), d)).toMatchObject({ ended: false, skipped: 'active_again', saved: 'saved' });
    expect(ops).toEqual(['claim brw_D', 'check brw_D', 'save org_1 brw_D bpf_P', 'check brw_D', 'release brw_D']);
  });

  test('a paused one this layer saves at release (its state changed under the claim) is never deleted unsaved', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_P', RELEASE, 'stopped'), d)).toMatchObject({ ended: false, skipped: 'active_again' });
    expect(ops).toEqual(['claim brw_P', 'release brw_P']);
  });

  test('a failed save still ends the session, and records the failure', async () => {
    const { d, ops } = deps([], { save: async () => { throw new BrowserError(502, 'browser_profile_save_failed', 'guest timeout'); } });
    expect(await endIdle(row('brw_F', RELEASE), d)).toEqual({ id: 'brw_F', ended: true, saved: 'not_saved', why: 'profile save failed: guest timeout' });
    expect(ops).toEqual(['claim brw_F', 'check brw_F', 'check brw_F', 'delete org_1 brw_F', 'record brw_F']);
  });

  test('a delete a live child refuses: the mark given back, tried again later, not recorded', async () => {
    const { d, ops } = deps([], { remove: async () => { throw new BrowserError(409, 'sandbox_has_children', 'has a child'); } });
    expect(await endIdle(row('brw_C', {}), d)).toMatchObject({ ended: false, skipped: 'has_children' });
    expect(ops).toEqual(['claim brw_C', 'check brw_C', 'release brw_C', 'tried brw_C']);
  });

  test('any other failure gives the mark back and throws', async () => {
    const { d, ops } = deps([], { remove: async () => { throw new Error('database down'); } });
    expect(await endIdle(row('brw_E', {}), d).catch((e) => e.message)).toBe('database down');
    expect(ops).toEqual(['claim brw_E', 'check brw_E', 'release brw_E']);
  });

  test('the reason it ended, per vendor', () => {
    expect(idleEndReason('kernel', '1')).toBe('ended after 1 idle minute (Kernel timeout_seconds)');
    expect(idleEndReason('anchor', '5')).toBe('ended after 5 idle minutes (Anchor idle_timeout)');
  });
});

describe('endIdleSessions', () => {
  test('one failing browser does not stop the pass', async () => {
    const rows = [row('brw_1', {}), row('brw_2', {}), row('brw_3', {})];
    const { d, ops } = deps(rows, {
      remove: async (_a, id) => { if (id === 'brw_2') throw new Error('database down'); ops.push(`delete ${id}`); },
    });
    const out = await endIdleSessions(d);
    expect(ops.filter((o) => o.startsWith('delete'))).toEqual(['delete brw_1', 'delete brw_3']);
    expect(out!.map((o) => o.id)).toEqual(['brw_1', 'brw_3']);
  });

  test('a pass that loses its lead stops before the next browser', async () => {
    const rows = [row('brw_1', {}), row('brw_2', {})];
    let leads = 1;
    const { d, ops } = deps(rows);
    const out = await endIdleSessions(d, () => leads-- > 0);
    expect(ops.filter((o) => o.startsWith('delete'))).toEqual(['delete org_1 brw_1']);
    expect(out!.at(-1)).toMatchObject({ id: 'brw_2', ended: false, skipped: 'not_leader' });
  });
});

