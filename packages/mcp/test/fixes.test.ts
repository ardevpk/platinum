// Coverage for the code-review fixes:
//  - run_code returns PARTIAL output + timed_out on a guest timeout
//  - fs_read past EOF yields non-negative counts + a clear marker
//  - DefaultSandboxManager verifies a cheap GET hint before a full LIST scan
import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { DefaultSandboxManager } from '../src/defaultSandbox.js';

const LIST = '/v1/sandboxes';
const RUNCODE = /^\/v1\/sandboxes\/[^/]+\/run-code$/;
const FILES = /^\/v1\/sandboxes\/[^/]+\/files$/;
const GET_ONE = /^\/v1\/sandboxes\/[^/]+$/;

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const taggedRow = (id: string, state = 'running') => ({
  id, state, metadata: { mcp_default: true }, createdAt: '2026-07-01T00:00:00Z',
});

describe('run_code timeout', () => {
  it('returns partial output + timed_out when the guest times out (inline error)', async () => {
    const m = routeMock([
      { method: 'POST', path: RUNCODE, respond: () => ({
        json: { stdout: 'printed before kill', stderr: '', exit_code: -1, error: 'timed out after 2000ms' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_code', { sandbox_id: 'sbx_a', code: 'x', lang: 'python', timeout_ms: 2000 });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.timed_out).toBe(true);
    expect(res.structuredContent!.stdout).toContain('printed before kill');
    expect(res.text).toContain('PARTIAL');
    await close();
  });
});

describe('fs_read past EOF', () => {
  it('clamps offset: empty slice, non-negative shown_bytes, clear marker', async () => {
    const m = routeMock([
      { method: 'GET', path: FILES, respond: () => ({ raw: 'short' }) }, // 5 bytes
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_read', { sandbox_id: 'sbx_a', path: '/f', offset: 100 });

    const sc = res.structuredContent!;
    expect(sc.content).toBe('');
    expect(sc.shown_bytes).toBe(0);          // never negative
    expect(sc.total_bytes).toBe(5);
    expect(sc.truncated).toBe(false);
    expect(sc.next_offset).toBeNull();
    expect(res.text).toContain('past end of file');
    await close();
  });
});

describe('DefaultSandboxManager hint', () => {
  it('verifies a GET hint on the 2nd call instead of re-listing', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [taggedRow('sbx_d')], total: 1, has_more: false } }) },
      { method: 'GET', path: GET_ONE, respond: () => ({ json: taggedRow('sbx_d') }) },
    ]);
    const mgr = new DefaultSandboxManager(pt(m.fetch));
    expect((await mgr.find())!.id).toBe('sbx_d'); // cold: scans
    expect((await mgr.find())!.id).toBe('sbx_d'); // warm: hint GET

    expect(m.count('GET', LIST)).toBe(1);          // listed once, not twice
    expect(m.countPath('GET', '/sbx_d')).toBe(1);  // hint verified via a cheap GET
  });

  it('re-scans when the hinted box is gone (404)', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [taggedRow('sbx_d')], total: 1, has_more: false } }) },
      { method: 'GET', path: GET_ONE, respond: () => ({ status: 404, json: { error: 'not found' } }) },
    ]);
    const mgr = new DefaultSandboxManager(pt(m.fetch));
    await mgr.find();           // cold scan → hint sbx_d
    await mgr.find();           // hint GET → 404 → clear → scan again
    expect(m.count('GET', LIST)).toBe(2);
  });
});
