// Fence for the error-code contract (2026-06-03). Before this, the API had 242
// hand-written `c.json({error})` sites with a `code` on only ~15 — clients had
// to string-match human messages. The structural fix is the ensureErrorCode
// middleware: EVERY 4xx/5xx {error} body gets a stable `code`. These tests lock
// in that guarantee AND that the middleware stays wired in server.ts.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveErrorCode, ensureErrorCode, err, ErrorCodes } from './apiError';

// Minimal fake Hono context: just enough for ensureErrorCode (reads/writes c.res).
function fakeCtx(res: Response) {
  return { res } as any;
}
const noop = async () => {};

test('deriveErrorCode is a stable status→code map (message-independent)', () => {
  expect(deriveErrorCode(404)).toBe('not_found');
  expect(deriveErrorCode(403)).toBe('forbidden');
  expect(deriveErrorCode(401)).toBe('unauthorized');
  expect(deriveErrorCode(409)).toBe('conflict');
  expect(deriveErrorCode(429)).toBe('rate_limited');
  expect(deriveErrorCode(503)).toBe('unavailable');
  expect(deriveErrorCode(500)).toBe('internal');
  expect(deriveErrorCode(418)).toBe('request_failed'); // unmapped 4xx
  expect(deriveErrorCode(599)).toBe('internal');       // unmapped 5xx
});

test('ensureErrorCode injects a status-derived code into an {error} body lacking one', async () => {
  const c = fakeCtx(new Response(JSON.stringify({ error: 'sandbox gone' }), { status: 404, headers: { 'content-type': 'application/json' } }));
  await ensureErrorCode(c, noop);
  expect(await c.res.json()).toEqual({ error: 'sandbox gone', code: 'not_found' });
  expect(c.res.status).toBe(404);
});

test('ensureErrorCode preserves an explicit code (semantic codes win)', async () => {
  const c = fakeCtx(new Response(JSON.stringify({ error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' }), { status: 409, headers: { 'content-type': 'application/json' } }));
  await ensureErrorCode(c, noop);
  const body = await c.res.json();
  expect(body.code).toBe('sandbox_not_running'); // NOT overwritten with the generic 'conflict'
  expect(body.state).toBe('stopped');
});

test('ensureErrorCode leaves 2xx and non-JSON responses untouched', async () => {
  const ok = fakeCtx(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
  await ensureErrorCode(ok, noop);
  expect(await ok.res.json()).toEqual({ ok: true });

  const text = fakeCtx(new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } }));
  await ensureErrorCode(text, noop);
  expect(await text.res.text()).toBe('nope');
});

test('err() returns the canonical {error, code, ...extra} envelope', () => {
  let captured: any;
  const c = { json: (b: any, s: number) => { captured = { b, s }; return captured; } } as any;
  err(c, 409, ErrorCodes.TEMPLATE_IN_USE, 'template still in use', { in_use: 3 });
  expect(captured.s).toBe(409);
  expect(captured.b).toEqual({ error: 'template still in use', code: 'template_in_use', in_use: 3 });
});

// The "never again" guard: the middleware must stay wired, or the structural
// guarantee silently evaporates and the contract drifts back to convention.
test('server.ts wires the ensureErrorCode middleware', () => {
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  expect(src.includes("from './apiError'"), 'server must import from apiError').toBe(true);
  expect(/app\.use\(\s*['"]\*['"]\s*,\s*ensureErrorCode\s*\)/.test(src), 'server must app.use ensureErrorCode globally').toBe(true);
  // Unknown routes must also return the JSON {error, code} envelope, not Hono's
  // plain-text 404.
  expect(/app\.notFound\(/.test(src), 'server must define a JSON app.notFound handler').toBe(true);
});
