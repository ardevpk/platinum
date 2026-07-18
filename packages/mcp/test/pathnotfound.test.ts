// Regression: a /files 404 is a missing PATH, not a missing sandbox.
// Break-test (2026-07-18) found fs_list on a bad path reported "Sandbox not
// found" and triggered a wasteful sandbox re-resolve/recreate.
import { describe, expect, test } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { isPathNotFound, toolErrorMessage } from '../src/errors.js';
import { NotFoundError } from '@platinum-dev/sdk';
import { routeMock, connectServer } from './helpers.js';

const TAGGED = {
  id: 'sbx_default', name: null, state: 'running', cpu: 1, ramMb: 512, diskGb: 2,
  createdAt: '2026-07-18T00:00:00Z', metadata: { mcp_default: true },
};

describe('path 404 vs sandbox 404', () => {
  test('isPathNotFound distinguishes files-endpoint 404s', () => {
    const filePath = new NotFoundError(404, {}, 'GET /v1/sandboxes/sbx_a/files/list → 404 [not_found]: open /x: no such file');
    const sbxPath = new NotFoundError(404, {}, 'POST /v1/sandboxes/sbx_a/exec → 404 [not_found]: not found');
    expect(isPathNotFound(filePath)).toBe(true);
    expect(isPathNotFound(sbxPath)).toBe(false);
    expect(toolErrorMessage(filePath)).toMatch(/Path not found/);
    expect(toolErrorMessage(filePath)).toMatch(/fs_list/);
    expect(toolErrorMessage(filePath)).not.toMatch(/Sandbox .* not found/);
  });

  test('fs_list on a bad path: path error, and NO sandbox recreate', async () => {
    const mock = routeMock([
      { method: 'GET', path: '/v1/sandboxes', respond: () => ({ json: { rows: [TAGGED], total: 1, has_more: false } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_default/files/list',
        respond: () => ({ status: 404, json: { error: 'open /nope: no such file', code: 'not_found' } }) },
    ]);
    const platinum = new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: mock.fetch });
    const { client, close } = await connectServer(platinum);
    const res = await client.callTool({ name: 'fs_list', arguments: { path: '/nope' } }) as any;
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Path not found/);
    expect(res.content[0].text).not.toMatch(/Sandbox .* not found/);
    // The bug was a spurious recreate: no POST /v1/sandboxes must happen.
    expect(mock.count('POST', '/v1/sandboxes')).toBe(0);
    await close();
  });
});
