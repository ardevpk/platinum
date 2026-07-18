// defaultSandbox.ts — tag-based rediscovery + single-flight create for the
// optional-sandbox_id default box. The frozen contract: creation is NEVER
// retried and concurrent first-calls must not double-spawn (double-billing).

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { DefaultSandboxManager, DEFAULT_TAG } from '../src/defaultSandbox.js';
import { routeMock } from './helpers.js';

const LIST = '/v1/sandboxes';
const CREATE = '/v1/sandboxes';

function client(mockFetch: typeof fetch): Platinum {
  return new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: mockFetch });
}

/** SandboxState-ish row for the list route. */
function row(id: string, state: string, tagged: boolean, createdAt: string) {
  return { id, state, metadata: tagged ? { [DEFAULT_TAG]: true } : {}, createdAt };
}

describe('DefaultSandboxManager.find', () => {
  it('returns only tagged rows in reusable states, preferring running over stopped', async () => {
    const rows = [
      // newest is a stopped tagged box; a running tagged box is older.
      row('running', 'running', true, '2026-07-01T00:00:00Z'),
      row('stopped', 'stopped', true, '2026-07-05T00:00:00Z'),
      row('untagged-running', 'running', false, '2026-07-10T00:00:00Z'), // no tag → excluded
      row('deleted-tagged', 'deleted', true, '2026-07-09T00:00:00Z'), // tagged but not reusable → excluded
    ];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: rows.length, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const found = await mgr.find();
    expect(found?.id).toBe('running'); // running wins even though stopped is newer
  });

  it('falls back to a stopped tagged box when no running one exists', async () => {
    const rows = [row('stopped', 'stopped', true, '2026-07-05T00:00:00Z')];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: 1, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect((await mgr.find())?.id).toBe('stopped');
  });

  it('returns undefined when no tagged reusable box exists', async () => {
    const rows = [row('untagged', 'running', false, '2026-07-05T00:00:00Z')];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: 1, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect(await mgr.find()).toBeUndefined();
  });
});

describe('DefaultSandboxManager.resolve', () => {
  it('reuses an existing tagged box — no create call', async () => {
    const rows = [row('reuse-me', 'running', true, '2026-07-05T00:00:00Z')];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: 1, has_more: false } }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'SHOULD_NOT_HAPPEN', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const r = await mgr.resolve();
    expect(r).toEqual({ id: 'reuse-me', created: false });
    expect(m.count('POST', CREATE)).toBe(0); // NO create
  });

  it('creates ONE ephemeral cpu1/ram256/disk2 box tagged mcp_default when none exists', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_new', state: 'running', host_id: 'h1' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const r = await mgr.resolve();
    expect(r).toEqual({ id: 'sbx_new', created: true });

    const create = m.calls.find((c) => c.method === 'POST' && c.path === CREATE);
    const body = create!.body as any;
    expect(body.type).toBe('ephemeral');
    expect(body.cpu).toBe(1);
    // 512, not less: pt-base enforces a 512 MB template minimum (live-verified).
    expect(body.ram_mb).toBe(512);
    expect(body.disk_gb).toBe(2);
    expect(body.metadata?.[DEFAULT_TAG]).toBe(true);
    expect(m.count('POST', CREATE)).toBe(1);
  });

  it('single-flights concurrent first calls into exactly ONE create', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_single', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));

    const [a, b] = await Promise.all([mgr.resolve(), mgr.resolve()]);
    expect(a.id).toBe('sbx_single');
    expect(b.id).toBe('sbx_single');
    expect(a.created).toBe(true);
    expect(m.count('POST', CREATE)).toBe(1); // two resolves, ONE spawn
  });

  it('propagates a create failure without auto-retrying within one resolve', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'POST', path: CREATE, respond: () => ({ status: 500, json: { error: 'boom' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));

    await expect(mgr.resolve()).rejects.toThrow();
    // The failing create was NOT retried inside the resolve — exactly one POST.
    expect(m.count('POST', CREATE)).toBe(1);

    // A fresh sequential resolve() makes a NEW attempt (single-flight lock cleared),
    // proving the manager doesn't cache the failure but also doesn't auto-retry it.
    await expect(mgr.resolve()).rejects.toThrow();
    expect(m.count('POST', CREATE)).toBe(2);
  });
});
