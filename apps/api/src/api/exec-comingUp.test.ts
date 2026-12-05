// POST /:id/exec on a sandbox that is on its way to running waits for it,
// bounded, instead of answering 409 sandbox_not_running at once.
//
// POST /:id/resume (and the SDK's resume()) answers before the guest runs, so a
// client that resumes and then runs a command landed in `resuming` and got 409
// for a sandbox a few hundred ms from running: a benchmark client's pause-resume
// benchmark, through a published SDK adapter, scored 0 on Dev (2026-12-04).
// Same stub rig as exec-no-requeue.test.ts: real handler, scripted DB reads, a
// fake in-VM agent, so no VM is needed.
import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

let selectQueue: any[][] = [];
let reads = 0;
const selectChain: any = {
  from() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { reads++; return Promise.resolve(selectQueue.shift() ?? []); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));
let execs = 0;
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  execInvm: async () => { execs++; return { ok: true, stdout: 'v22\n', stderr: '', exit_code: 0 }; },
}));

const { sandboxesRoute } = await import('./sandboxes');
const { __setConfigValueForTest, execWaitComingUpEnabled } = await import('../config');
const ORG = 'org_comingup';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const row = (id: string, state: string) => ({
  id, orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state, deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: null,
});
const exec = (id: string) => app.request(`/${id}/exec`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cmd: ['node', '-v'], timeout_ms: 30000 }),
});

beforeEach(() => {
  execs = 0; reads = 0; delete process.env.PT_EXEC_COMING_UP_WAIT_MS;
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { execWaitComingUp: true } });
  __setConfigValueForTest('flags.exec_wait_coming_up', undefined);
});

test('a resuming sandbox that comes up during the call runs the command (was 409)', async () => {
  selectQueue = [
    [row('sbx_cu1', 'resuming')],                          // the request's row
    [{ state: 'resuming', deletedAt: null }],              // still coming up
    [{ state: 'running', deletedAt: null }],               // up
    [row('sbx_cu1', 'running')],                           // re-read after the cache drop
  ];
  const r = await exec('sbx_cu1');
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body).slice(0, 200)).toBe(200);
  expect(execs).toBe(1);
});

test('a stopped sandbox is still refused at once, without waiting', async () => {
  selectQueue = [[row('sbx_cu2', 'stopped')]];
  const t0 = Date.now();
  const r = await exec('sbx_cu2');
  expect(r.status).toBe(409);
  expect(((await r.json()) as any).code).toBe('sandbox_not_running');
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(reads).toBe(1);
  expect(execs).toBe(0);
});

test('a sandbox that stays coming up past the wait is refused, and no command runs', async () => {
  process.env.PT_EXEC_COMING_UP_WAIT_MS = '300';
  selectQueue = [[row('sbx_cu3', 'starting')], ...Array.from({ length: 50 }, () => [{ state: 'starting', deletedAt: null }])];
  const t0 = Date.now();
  const r = await exec('sbx_cu3');
  const body = await r.json() as any;
  expect(r.status).toBe(409);
  expect(body.state).toBe('starting');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
  expect(Date.now() - t0).toBeLessThan(5000);
  expect(execs).toBe(0);
});

test('a coming-up sandbox that stops during the wait is refused with the state it reached', async () => {
  selectQueue = [
    [row('sbx_cu6', 'resuming')],
    [{ state: 'resuming', deletedAt: null }],
    [{ state: 'stopped', deletedAt: null }],
    [row('sbx_cu6', 'stopped')],
  ];
  const r = await exec('sbx_cu6');
  const body = await r.json() as any;
  expect(r.status).toBe(409);
  expect(body.code).toBe('sandbox_not_running');
  expect(body.state).toBe('stopped');                     // was "resuming": the state the call arrived in
  expect(execs).toBe(0);
});

test('a coming-up sandbox deleted during the wait is a 404', async () => {
  selectQueue = [[row('sbx_cu4', 'resuming')], [{ state: 'resuming', deletedAt: new Date() }]];
  const r = await exec('sbx_cu4');
  expect(r.status).toBe(404);
  expect(execs).toBe(0);
});

test('off by default: without the org setting a resuming sandbox is refused at once, as before', async () => {
  __setConfigValueForTest('limits.org_overrides', {});
  selectQueue = [[row('sbx_cu5', 'resuming')], [{ state: 'running', deletedAt: null }]];
  const r = await exec('sbx_cu5');
  expect(r.status).toBe(409);
  expect(reads).toBe(1);
  expect(execs).toBe(0);
});

test('the org setting wins over the global flag both ways', () => {
  __setConfigValueForTest('limits.org_overrides', { on: { execWaitComingUp: true }, off: { execWaitComingUp: false } });
  __setConfigValueForTest('flags.exec_wait_coming_up', false);
  expect(execWaitComingUpEnabled('on')).toBe(true);
  expect(execWaitComingUpEnabled('other')).toBe(false);
  __setConfigValueForTest('flags.exec_wait_coming_up', true);
  expect(execWaitComingUpEnabled('off')).toBe(false);
  expect(execWaitComingUpEnabled('other')).toBe(true);
  __setConfigValueForTest('flags.exec_wait_coming_up', undefined);
});

test('the resume-on-call section header sits on its own functions, not on the coming-up wait', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./sandboxes.ts', import.meta.url), 'utf8');
  const at = src.indexOf('// ── resume on call');
  expect(at).toBeGreaterThan(0);
  // The first line after the header's comment block is the section's first function.
  const after = src.slice(at).split('\n').find((l) => !l.startsWith('//'));
  expect(after).toBe('function resumeRequested(c: any): boolean {');
});
