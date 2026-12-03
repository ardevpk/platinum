// A sealed profile (exportable: false) against the rest of /v1/browsers, on real Postgres: what
// it promises (its state never leaves through the API) holds for the browsers started from it.
//
// Gap 1, laundering: a browser started from sealed profile A, saved into a new exportable
// profile B, put A's state in B's download. A browser started from a sealed profile now saves only
// into a sealed one, decided by the tag its create put on its sandbox (browser_profile_sealed,
// service channel), so deleting A first changes nothing.
//
// Gap 2, CDP: such a browser had cdp_access "full", so whoever held its CDP URL read every cookie.
// Its CDP is now restricted by default, and an explicit "full" is refused before any sandbox exists.
//
// The sandbox layer is faked at its one entry point (internalRequest) and the guest at execInvm and
// writeFile, as in browsers.tenancy.int.test.ts; the tables, the routes, the encryption and the
// audit writer are real.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE, CDP_ACCESS_ENV, CDP_FILTER_FILE } from '../browsers/image';
import { sealedExposeRefusal, sealedRouteFor } from '../sealedSandboxGate';

// Profiles are encrypted under secrets.ts's key.
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
type Call = { method: string; path: string; body?: any; service?: any };
const calls: Call[] = [];
// Every guest step: the profile's capture and load, the filter's write, and every other exec.
const guest: { op: string; sandboxId: string; path?: string; cmd?: string }[] = [];
// What the capture script reads from the guest's Chromium.
let guestState: unknown = { cookies: [], origins: [] };
let templateId = '';

// The dispatcher's two functions are its whole runtime surface (the rest is a type), and importing
// the real one would load the sandboxes route; the guest agent keeps its real exports.
const realInvm = await import('../invmAgent');
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ method, path, body, service });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && path.includes('/expose/')) return { status: 200, body: {} };
    if (method === 'POST' && path.endsWith('/pause')) {
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'stopped' } };
    }
    if (method === 'POST' && path.endsWith('/resume')) {
      await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'running' } };
    }
    if (method === 'DELETE') {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'capture') {
      guest.push({ op: 'capture', sandboxId });
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, state: guestState }) + '\n' };
    }
    if (cmd[0] === 'node' && cmd[3] === 'load') {
      guest.push({ op: 'load', sandboxId });
      return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":2,"origins":1}\n' };
    }
    // The restricted-CDP proof: a client of the proxy is refused the cookies (exit 0).
    if (cmd[3] === 'restricted-cdp-probe') { guest.push({ op: 'proof', sandboxId }); return { ok: true, exit_code: 0, stdout: '' }; }
    guest.push({ op: 'exec', sandboxId, cmd: cmd.join(' ') });
    // Every other exec is the CDP probe (or the launch-dir wait, or the filter's move): it succeeds.
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async (sandboxId: string, path: string) => {
    guest.push({ op: path.startsWith(CDP_FILTER_FILE) ? 'filter-write' : 'state-write', sandboxId, path });
  },
  deletePath: async (sandboxId: string, path: string) => { guest.push({ op: 'delete', sandboxId, path }); return { ok: true }; },
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H().post('/from-image', (c: any) => c.json({ error: 'no builds here' }, 500)) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');
const { flushAudit } = await import('../audit');

let org = '';
const call = async (method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

// What Playwright's storageState() writes; every value that must never leave carries "secret-".
const SEALED_STATE = {
  cookies: [{ name: 'sid', value: 'secret-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'secret-ls-value' }] }],
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.sealedCompose.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.sealedCompose.int.test');
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

const reset = () => { calls.length = 0; guest.length = 0; guestState = { cookies: [], origins: [] }; };
const newProfile = async (name: string, extra: Record<string, unknown> = {}) => {
  const made = await call('POST', '/v1/browsers/profiles', { name, ...extra });
  expect(made.status).toBe(201);
  return made.body.id as string;
};
/** A sealed profile holding SEALED_STATE, and a running browser started from it. */
const sealedBrowser = async (name: string) => {
  const source = await newProfile(`${name}-source`, { exportable: false });
  expect((await call('PUT', `/v1/browsers/profiles/${source}/state`, SEALED_STATE)).status).toBe(200);
  const b = await call('POST', '/v1/browsers', { name, profile_id: source });
  expect(b.status).toBe(201);
  // Chromium in that browser holds the sealed profile's cookies, and whatever its sites added.
  guestState = SEALED_STATE;
  return { source, browser: b.body };
};
const sandboxMetadata = async (sandboxId: string) =>
  ((await pg`SELECT metadata FROM sandboxes WHERE id = ${sandboxId}`)[0]?.metadata ?? {}) as Record<string, unknown>;

// ── gap 1: laundering through save-profile ──────────────────────────────────

dbTest('a browser started from a sealed profile cannot save into an exportable profile, so the sealed state is never downloaded', async () => {
  reset();
  const { browser } = await sealedBrowser('launder');
  const target = await newProfile('launder-target');

  guest.length = 0;
  const saved = await call('POST', `/v1/browsers/${browser.id}/save-profile`, { profile_id: target });
  expect(saved.status).toBe(403);
  expect(saved.body.code).toBe('profile_sealed');
  expect(saved.body.error).toContain('saves only into a sealed profile');
  // Refused before the guest was asked: nothing was captured, nothing stored.
  expect(guest.filter((g) => g.op === 'capture')).toEqual([]);
  const after = await call('GET', `/v1/browsers/profiles/${target}`);
  expect(after.body).toMatchObject({ exportable: true, cookie_count: 0, saved_at: null });
  const dl = await call('GET', `/v1/browsers/profiles/${target}/state`);
  expect(dl.status).toBe(200);
  expect(JSON.stringify(dl.body)).not.toContain('secret-');

  // The refusal is in the audit log, with its code.
  await flushAudit();
  const rows = await pg`SELECT status, metadata FROM audit_events WHERE action = 'browser.save_profile' AND resource_id = ${target}`;
  expect(rows.map((r: any) => [r.status, r.metadata.code, r.metadata.browser_id])).toEqual([['error', 'profile_sealed', browser.id]]);
  await call('DELETE', `/v1/browsers/${browser.id}`);
}, 30_000);

dbTest('a browser started from a sealed profile still saves into a sealed profile: its own, or another', async () => {
  reset();
  const { source, browser } = await sealedBrowser('sealed-target');
  const other = await newProfile('sealed-target-other', { exportable: false });
  for (const pid of [source, other]) {
    const saved = await call('POST', `/v1/browsers/${browser.id}/save-profile`, { profile_id: pid });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ id: pid, exportable: false, cookie_count: 1 });
    expect(JSON.stringify(saved.body)).not.toContain('secret-');
    expect((await call('GET', `/v1/browsers/profiles/${pid}/state`)).body.code).toBe('profile_sealed');
  }
  await call('DELETE', `/v1/browsers/${browser.id}`);
}, 30_000);

dbTest('the seal is the tag the create put on the sandbox: deleting the sealed profile first does not free the browser', async () => {
  reset();
  const { source, browser } = await sealedBrowser('deleted-source');
  const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(create.service).toEqual({ browser_id: browser.id, browser_profile_id: source, browser_profile_sealed: true });
  expect(create.body.metadata).toBeUndefined();
  expect((await sandboxMetadata(browser.sandbox_id)).browser_profile_sealed).toBe(true);

  // The source is gone; nothing at save time could look it up.
  expect((await call('DELETE', `/v1/browsers/profiles/${source}`)).status).toBe(200);
  expect((await call('GET', `/v1/browsers/profiles/${source}`)).status).toBe(404);
  const target = await newProfile('deleted-source-target');
  const saved = await call('POST', `/v1/browsers/${browser.id}/save-profile`, { profile_id: target });
  expect([saved.status, saved.body.code]).toEqual([403, 'profile_sealed']);
  expect(JSON.stringify((await call('GET', `/v1/browsers/profiles/${target}/state`)).body)).not.toContain('secret-');
  // Still free to save into a sealed profile.
  const sealedTarget = await newProfile('deleted-source-sealed', { exportable: false });
  expect((await call('POST', `/v1/browsers/${browser.id}/save-profile`, { profile_id: sealedTarget })).status).toBe(200);
  await call('DELETE', `/v1/browsers/${browser.id}`);
}, 30_000);

dbTest('a browser\'s own metadata cannot clear the seal: owner tags stay on the browser row, never on its sandbox', async () => {
  reset();
  const source = await newProfile('tagged-source', { exportable: false });
  const b = await call('POST', '/v1/browsers', { profile_id: source, metadata: { browser_profile_sealed: 'false' } });
  expect(b.status).toBe(201);
  expect(b.body.metadata).toEqual({ browser_profile_sealed: 'false' });
  expect((await sandboxMetadata(b.body.sandbox_id)).browser_profile_sealed).toBe(true);
  const target = await newProfile('tagged-target');
  expect((await call('POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: target })).body.code).toBe('profile_sealed');
  await call('DELETE', `/v1/browsers/${b.body.id}`);
}, 30_000);

// ── gap 2: sealed profile vs CDP ────────────────────────────────────────────

dbTest('a sealed profile with an explicit cdp_access "full" is refused with 403 profile_sealed before any sandbox exists', async () => {
  reset();
  const source = await newProfile('full-cdp', { exportable: false });
  expect((await call('PUT', `/v1/browsers/profiles/${source}/state`, SEALED_STATE)).status).toBe(200);
  const before = (await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n;
  const r = await call('POST', '/v1/browsers', { profile_id: source, cdp_access: 'full' });
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('profile_sealed');
  expect(r.body.error).toContain('cdp_access "restricted"');
  expect(JSON.stringify(r.body)).not.toContain('secret-');
  // No sandbox asked for, no browser row, nothing written into any guest.
  expect(calls).toEqual([]);
  expect(guest).toEqual([]);
  expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n).toBe(before);
}, 30_000);

dbTest('a sealed profile\'s browser has restricted CDP by default: the filter goes in and is proven before the profile loads', async () => {
  reset();
  const { browser } = await sealedBrowser('default-restricted');
  expect(browser.cdp_access).toBe('restricted');
  const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(create.body.envVars[CDP_ACCESS_ENV]).toBe('restricted');
  const ops = guest.filter((g) => g.sandboxId === browser.sandbox_id).map((g) => g.op);
  expect(ops).toContain('filter-write');
  // The proof (a client of the proxy refused the cookies) comes before the profile's state goes in.
  expect(ops.indexOf('proof')).toBeGreaterThan(ops.indexOf('filter-write'));
  expect(ops.indexOf('state-write')).toBeGreaterThan(ops.indexOf('proof'));

  // Asking for restricted outright is the same browser.
  reset();
  const source = await newProfile('explicit-restricted', { exportable: false });
  const r = await call('POST', '/v1/browsers', { profile_id: source, cdp_access: 'restricted' });
  expect([r.status, r.body.cdp_access]).toEqual([201, 'restricted']);
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars[CDP_ACCESS_ENV]).toBe('restricted');
  for (const id of [browser.id, r.body.id]) await call('DELETE', `/v1/browsers/${id}`);
}, 30_000);

dbTest('later CDP URLs of a sealed profile\'s browser (cdp-url, rotate, resume) leave its restriction alone', async () => {
  reset();
  const { browser } = await sealedBrowser('later-urls');
  calls.length = 0; guest.length = 0;
  for (const body of [{}, { ttl_seconds: 120 }, { rotate: true }]) {
    const r = await call('POST', `/v1/browsers/${browser.id}/cdp-url`, body);
    expect(r.status).toBe(200);
    expect(r.body.cdp_url).toMatch(/^wss?:\/\//);
  }
  expect((await call('POST', `/v1/browsers/${browser.id}/pause`)).status).toBe(200);
  const resumed = await call('POST', `/v1/browsers/${browser.id}/resume`);
  expect(resumed.status).toBe(200);
  expect(resumed.body.cdp_url).toMatch(/^wss?:\/\//);
  // The mode lives in the guest (its env and the root-owned filter on its root disk): no mint
  // touched either, and none asked the sandbox layer to change the browser's env.
  expect(guest.filter((g) => g.op !== 'exec' || g.cmd?.includes(CDP_FILTER_FILE))).toEqual([]);
  expect(calls.filter((c) => /\/env$/.test(c.path) || (c.method === 'PATCH'))).toEqual([]);
  expect(calls.map((c) => `${c.method} ${c.path.replace(browser.sandbox_id, ':sbx')}`).sort()).toEqual([
    'DELETE /:sbx/expose/3000', 'POST /:sbx/pause', 'POST /:sbx/resume',
  ]);
  await call('DELETE', `/v1/browsers/${browser.id}`);
}, 30_000);

dbTest('a sealed browser\'s whole life asks the sandbox route only for what the sandbox seal leaves open', async () => {
  reset();
  const { browser } = await sealedBrowser('whole-life');
  const sealedTarget = await newProfile('whole-life-sealed', { exportable: false });
  expect((await call('POST', `/v1/browsers/${browser.id}/save-profile`, { profile_id: sealedTarget })).status).toBe(200);
  expect((await call('POST', `/v1/browsers/${browser.id}/pause`)).status).toBe(200);
  expect((await call('POST', `/v1/browsers/${browser.id}/resume`)).status).toBe(200);
  expect((await call('POST', `/v1/browsers/${browser.id}/cdp-url`, { rotate: true })).status).toBe(200);
  expect((await call('DELETE', `/v1/browsers/${browser.id}`)).status).toBe(200);
  // Every sandbox call the service made: none is one the seal refuses (sealedSandboxGate.ts), and
  // api/sandboxes.sealedGate.int.test.ts sends these same calls to the real route for a sealed sandbox.
  const refused = calls.filter((c) => c.path !== '/' && (sealedRouteFor(c.method, c.path)
    || (c.method === 'POST' && c.path.endsWith('/expose') && sealedExposeRefusal(c.body))));
  expect(refused).toEqual([]);
  expect([...new Set(calls.map((c) => `${c.method} ${c.path.replace(browser.sandbox_id, ':sbx')}`))].sort()).toEqual([
    'DELETE /:sbx', 'DELETE /:sbx/expose/3000', 'POST /', 'POST /:sbx/pause', 'POST /:sbx/resume',
  ]);
  // The guest steps (profile load and save, CDP filter and probes) went to the guest agent, not a route.
  expect(guest.some((g) => g.op === 'capture') && guest.some((g) => g.op === 'load') && guest.some((g) => g.op === 'filter-write')).toBe(true);
}, 30_000);

// ── unsealed profiles are unchanged ─────────────────────────────────────────

dbTest('an exportable profile is unchanged: full CDP by default or on request, no seal on its sandbox, saves anywhere', async () => {
  reset();
  const source = await newProfile('open-source');
  expect((await call('PUT', `/v1/browsers/profiles/${source}/state`, SEALED_STATE)).status).toBe(200);
  const made: string[] = [];
  for (const body of [{ profile_id: source }, { profile_id: source, cdp_access: 'full' }]) {
    calls.length = 0; guest.length = 0;
    const b = await call('POST', '/v1/browsers', body);
    expect([b.status, b.body.cdp_access]).toEqual([201, 'full']);
    made.push(b.body.id);
    const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
    expect(create.service).toEqual({ browser_id: b.body.id, browser_profile_id: source });
    expect(create.body.envVars?.[CDP_ACCESS_ENV]).toBeUndefined();
    expect(guest.some((g) => g.op === 'filter-write' || g.op === 'proof')).toBe(false);
    expect((await sandboxMetadata(b.body.sandbox_id)).browser_profile_sealed).toBeUndefined();
  }
  // It may still ask for restricted.
  const restricted = await call('POST', '/v1/browsers', { profile_id: source, cdp_access: 'restricted' });
  expect([restricted.status, restricted.body.cdp_access]).toEqual([201, 'restricted']);
  made.push(restricted.body.id);

  // Saves into an exportable profile and a sealed one alike.
  guestState = SEALED_STATE;
  for (const target of [await newProfile('open-target'), await newProfile('open-target-sealed', { exportable: false })]) {
    const saved = await call('POST', `/v1/browsers/${made[0]}/save-profile`, { profile_id: target });
    expect([saved.status, saved.body.cookie_count]).toEqual([200, 1]);
  }
  for (const id of made) await call('DELETE', `/v1/browsers/${id}`);
}, 30_000);
