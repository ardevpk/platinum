import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { RUNNER_NAME_KEY } from './image';
import { RUNNER_IO_CLASS, runnerIoClass, runnerSpawnOf } from './ioClass';

/** A reader that answers with `rows` and records how often it was asked. */
function reader(rows: unknown[]) {
  const calls: unknown[] = [];
  const chain: any = {
    from: () => chain,
    where: (w: unknown) => { calls.push(w); return chain; },
    limit: async () => rows,
  };
  return { q: { select: () => chain }, calls };
}

describe('runnerIoClass', () => {
  test('a create the runner controller sent and recorded is a runner VM', async () => {
    const { q, calls } = reader([{ orgId: 'org_1' }]);
    expect(await runnerIoClass(q, 'org_1', { [RUNNER_NAME_KEY]: 'platinum-abc' }, 'platinum-abc')).toBe(RUNNER_IO_CLASS);
    expect(calls.length).toBe(1);
  });

  test('metadata naming a runner the controller never recorded is not', async () => {
    const { q } = reader([]);
    expect(await runnerIoClass(q, 'org_1', { [RUNNER_NAME_KEY]: 'made-up' }, 'made-up')).toBeNull();
  });

  // An org member can read a creating runner's name (GET /v1/runners/vms) and
  // put it in a create of their own: the row exists, the create is still not the runner's.
  test('a caller naming a live runner, without the controller marker, is not; no read', async () => {
    const { q, calls } = reader([{ orgId: 'org_1' }]);
    expect(await runnerIoClass(q, 'org_1', { [RUNNER_NAME_KEY]: 'platinum-abc' }, null)).toBeNull();
    expect(await runnerIoClass(q, 'org_1', { [RUNNER_NAME_KEY]: 'platinum-abc' }, 'platinum-other')).toBeNull();
    expect(calls.length).toBe(0);
  });

  test('no runner name: no read at all', async () => {
    for (const md of [undefined, null, {}, { [RUNNER_NAME_KEY]: '' }, { [RUNNER_NAME_KEY]: 7 }]) {
      const { q, calls } = reader([{ orgId: 'org_1' }]);
      expect(await runnerIoClass(q, 'org_1', md as any, 'platinum-abc')).toBeNull();
      expect(calls.length).toBe(0);
    }
  });

  test('runnerSpawnOf reads only the in-process service metadata', () => {
    expect(runnerSpawnOf({ env: { __serviceMetadata: { runner_name: 'platinum-abc' } } })).toBe('platinum-abc');
    for (const env of [undefined, {}, { __serviceMetadata: { browser_id: 'brw_x' } }, { __serviceMetadata: { runner_name: '' } },
      { __serviceMetadata: { runner_name: 7 } }, { __serviceMetadata: 'platinum-abc' }]) {
      expect(runnerSpawnOf({ env })).toBeNull();
    }
  });

  test('the sandbox create sends it to the host on a cold boot; the controller marks its create', () => {
    const src = readFileSync(join(import.meta.dir, '../api/sandboxes.ts'), 'utf8');
    expect(src).toContain('const ioClass = await runnerIoClass(tx, auth.orgId, body.metadata, runnerSpawnOf(c));');
    expect(src).toContain('...(ioClass ? { ioClass } : {})');
    const ctl = readFileSync(join(import.meta.dir, 'controller.ts'), 'utf8');
    expect(ctl).toContain('internalRequest<any>(orgAuth(orgId), method, path, body, undefined, service)');
    expect(ctl).toMatch(/sandboxSpec\(tpl\.templateId, l, vm\.runnerName,[^\n]*CREATE_TIMEOUT_MS,\s*(\/\/[^\n]*\n\s*)*\{ runner_name: vm\.runnerName \}\)/);
  });
});
