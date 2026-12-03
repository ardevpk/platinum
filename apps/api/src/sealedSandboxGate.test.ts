// The sealed-browser gate's table (sealedSandboxGate.ts), and the terminal WebSocket's preflight,
// which server.ts runs ahead of the Hono routes. The routes themselves are proven against real
// rows in api/sandboxes.sealedGate.int.test.ts.
import { expect, test } from 'bun:test';
import {
  BROWSER_PROFILE_SEALED, SEALED_BROWSER_CDP_PORT, isSealedSandbox, sealedExposeRefusal, sealedRouteFor,
} from './sealedSandboxGate';
import { BROWSER_PORT } from './browsers/image';
import { terminalPreflight } from './terminalPreflight';

const id = 'sbx_01KZ00000000000000000000GT';

test('the CDP port the gate keeps open is the browser\'s own', () => {
  expect(SEALED_BROWSER_CDP_PORT).toBe(BROWSER_PORT);
});

test('only the service\'s true counts as the seal', () => {
  expect(isSealedSandbox({ [BROWSER_PROFILE_SEALED]: true, browser_id: 'brw_x' })).toBe(true);
  for (const m of [null, undefined, {}, { [BROWSER_PROFILE_SEALED]: 'true' }, { [BROWSER_PROFILE_SEALED]: false }, [BROWSER_PROFILE_SEALED], 'x']) {
    expect(isSealedSandbox(m)).toBe(false);
  }
});

test('every route that reads, writes or copies the disk, or runs code, is in the table', () => {
  const refused: [string, string][] = [
    ['POST', 'exec'], ['POST', 'run-code'], ['POST', 'processes'], ['GET', 'processes'], ['GET', 'processes/h1/stream'],
    ['POST', 'processes/h1/stdin'], ['POST', 'schedules'], ['GET', 'terminal'], ['GET', 'files'], ['PUT', 'files'],
    ['PUT', 'files/atomic'], ['GET', 'files/list'], ['GET', 'files/stat'], ['GET', 'files/find'], ['GET', 'files/grep'],
    ['GET', 'files/watch'], ['DELETE', 'files'], ['POST', 'files/replace'], ['POST', 'files/mkdir'], ['POST', 'ssh-keys'],
    ['PATCH', 'env'], ['POST', 'snapshot'], ['GET', 'snapshots'], ['DELETE', 'snapshots/snap_1'], ['POST', 'restore'],
    ['POST', 'fork'], ['POST', 'clone'], ['POST', 'backup'], ['POST', 'restore-from-backup'],
    ['POST', 'volumes/data'], ['DELETE', 'volumes/data'], ['POST', 'volumes/data/commit'], ['POST', 'volumes/data/pull'],
    ['POST', 'layout'], ['POST', 'agent/upgrade'], ['GET', 'logs'],
  ];
  expect(refused.filter(([m, p]) => !sealedRouteFor(m, `/${id}/${p}`)).map(([m, p]) => `${m} ${p}`)).toEqual([]);
});

test('what the browsers service sends, and the control-plane reads, stay open', () => {
  const open: [string, string][] = [
    ['GET', ''], ['POST', 'pause'], ['POST', 'resume'], ['POST', 'stop'], ['POST', 'start'], ['POST', 'restart'],
    ['POST', 'archive'], ['DELETE', ''], ['POST', 'expose'], ['DELETE', 'expose/3000'], ['POST', 'expose/revoke'],
    ['GET', 'metrics'], ['GET', 'events'], ['GET', 'usage'], ['GET', 'network'], ['GET', 'children'],
    ['GET', 'volumes'], ['GET', 'volumes/data'], ['GET', 'agent'], ['POST', 'resize'],
  ];
  expect(open.filter(([m, p]) => sealedRouteFor(m, `/${id}${p ? '/' + p : ''}`)).map(([m, p]) => `${m} ${p}`)).toEqual([]);
});

test('expose: only the browser\'s own CDP port, privately, over http', () => {
  for (const b of [{ port: 3000 }, { port: 3000, public: false }, { port: 3000, public: false, ttl_seconds: 600 }, { port: 3000, protocol: 'http' }]) {
    expect(sealedExposeRefusal(b)).toBeNull();
  }
  for (const b of [{ port: 8080 }, { port: 3000, public: true }, { port: 3000, protocol: 'tcp' }, { port: 3000, direct: true },
    { port: 3000, proxy_protocol: false }, { port: '3000' }, {}]) {
    const r = sealedExposeRefusal(b as any);
    expect(r?.status).toBe(403);
    expect(r?.body.code).toBe('profile_sealed');
  }
});

test('the terminal WebSocket is refused before the upgrade, for an admin too, with the seal\'s answer', async () => {
  const row = (sealed?: boolean) => ({ orgId: 'org_a', state: 'running', runtime: null, deletedAt: null, sealed });
  for (const role of ['org', 'admin']) {
    const r = terminalPreflight(id, row(true), { role, orgId: 'org_a' }, 'websocket');
    expect(r?.status).toBe(403);
    expect(((await r!.json()) as { code?: string }).code).toBe('profile_sealed');
  }
  expect(terminalPreflight(id, row(false), { role: 'org', orgId: 'org_a' }, 'websocket')).toBeNull();
  expect(terminalPreflight(id, row(undefined), { role: 'org', orgId: 'org_a' }, 'websocket')).toBeNull();
  // Another org's sealed sandbox is still a 404: the seal never says which ids exist.
  expect(terminalPreflight(id, row(true), { role: 'org', orgId: 'org_b' }, 'websocket')?.status).toBe(404);
});
