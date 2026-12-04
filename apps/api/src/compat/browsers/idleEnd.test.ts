// The compat idle sweep's decisions (idleEnd.ts endIdle / endIdleSessions), with the database
// and the browsers service faked at its deps: which idle Kernel and Anchor sessions are saved
// before they end, which cannot be, and that every one ends whether or not its save worked.
// The row selection runs against real Postgres in idleEnd.int.test.ts.

import { describe, expect, test } from 'bun:test';
import { BrowserError } from '../../browsers/service';
import { BOOK } from './core/mapping';
import { endIdle, endIdleSessions, idleEndReason, type IdleDeps, type IdleOutcome, type IdleRow } from './idleEnd';

function deps(rows: IdleRow[], over: Partial<IdleDeps> = {}) {
  const ops: string[] = [];
  const recorded: [string, IdleOutcome][] = [];
  const d: IdleDeps = {
    rows: async () => rows,
    save: async (auth, id, pid) => { ops.push(`save ${auth.orgId} ${id} ${pid}`); },
    remove: async (auth, id) => { ops.push(`delete ${auth.orgId} ${id}`); },
    record: async (row, o) => { recorded.push([row.id, o]); },
    ...over,
  };
  return { d, ops, recorded };
}

const row = (id: string, meta: Record<string, string>, state = 'running'): IdleRow => ({
  id, org_id: 'org_1', state, metadata: { [BOOK.vendor]: 'kernel', [BOOK.idleEnd]: '1', ...meta },
});

describe('endIdle', () => {
  test('a session this layer saves at its release: saved while Chromium runs, then deleted', async () => {
    const { d, ops, recorded } = deps([]);
    const out = await endIdle(row('brw_A', { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'release' }), d);
    expect(ops).toEqual(['save org_1 brw_A bpf_P', 'delete org_1 brw_A']);
    expect(out).toEqual({ id: 'brw_A', ended: true, saved: 'saved' });
    expect(recorded.map(([id]) => id)).toEqual(['brw_A']);
  });

  test('a session the native API saves at every stop, or one with no profile: deleted only', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_N', { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'native' }), d)).toEqual({ id: 'brw_N', ended: true, saved: 'native' });
    expect(await endIdle(row('brw_0', {}), d)).toEqual({ id: 'brw_0', ended: true, saved: 'none' });
    expect(ops).toEqual(['delete org_1 brw_N', 'delete org_1 brw_0']);
  });

  test('a paused one (the native backstop fired) ends without a save, and says why', async () => {
    const { d, ops } = deps([]);
    const out = await endIdle(row('brw_P', { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'release' }, 'stopped'), d);
    expect(ops).toEqual(['delete org_1 brw_P']);
    expect(out).toEqual({ id: 'brw_P', ended: true, saved: 'not_saved', why: 'the browser was paused, so its profile could not be read' });
  });

  test('a failed save still ends the session, and records the failure', async () => {
    const { d, ops } = deps([], { save: async () => { throw new BrowserError(502, 'browser_profile_save_failed', 'guest timeout'); } });
    const out = await endIdle(row('brw_F', { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'release' }), d);
    expect(ops).toEqual(['delete org_1 brw_F']);
    expect(out).toEqual({ id: 'brw_F', ended: true, saved: 'not_saved', why: 'profile save failed: guest timeout' });
  });

  test('a delete a live child refuses is left for the next pass, unrecorded', async () => {
    const { d, recorded } = deps([], { remove: async () => { throw new BrowserError(409, 'sandbox_has_children', 'has a child'); } });
    expect((await endIdle(row('brw_C', {}), d)).ended).toBe(false);
    expect(recorded).toEqual([]);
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
    expect(ops).toEqual(['delete brw_1', 'delete brw_3']);
    expect(out!.map((o) => o.id)).toEqual(['brw_1', 'brw_3']);
  });
});
