import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { RUNNER_NAME_KEY } from './image';
import { RUNNER_IO_CLASS, runnerIoClass } from './ioClass';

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
  test('a create the runner controller recorded is a runner VM', async () => {
    const { q, calls } = reader([{ orgId: 'org_1' }]);
    expect(await runnerIoClass(q, 'org_1', { [RUNNER_NAME_KEY]: 'platinum-abc' })).toBe(RUNNER_IO_CLASS);
    expect(calls.length).toBe(1);
  });

  test('metadata naming a runner the controller never recorded is not', async () => {
    const { q } = reader([]);
    expect(await runnerIoClass(q, 'org_1', { [RUNNER_NAME_KEY]: 'made-up' })).toBeNull();
  });

  test('no runner name: no read at all', async () => {
    for (const md of [undefined, null, {}, { [RUNNER_NAME_KEY]: '' }, { [RUNNER_NAME_KEY]: 7 }]) {
      const { q, calls } = reader([{ orgId: 'org_1' }]);
      expect(await runnerIoClass(q, 'org_1', md as any)).toBeNull();
      expect(calls.length).toBe(0);
    }
  });

  test('the sandbox create sends it to the host on a cold boot', () => {
    const src = readFileSync(join(import.meta.dir, '../api/sandboxes.ts'), 'utf8');
    expect(src).toContain('const ioClass = await runnerIoClass(tx, auth.orgId, body.metadata);');
    expect(src).toContain('...(ioClass ? { ioClass } : {})');
  });
});
