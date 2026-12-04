// /v1/browsers against real Postgres: the namespace's off switch, tenant
// isolation, that a failed start deletes its sandbox and leaves the browser
// `failed`, a Chromium that stops answering, and an upgrade to a new template
// recipe. The sandbox layer is faked at its one entry point
// (internalRequest), the in-guest CDP probe at execInvm and the template build
// at the templates route; everything else (the browsers table, status
// derivation, CDP URL minting off the sandbox's exposure) is real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { withEnvSum } from '../browsers/service';
import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_SANDBOX, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, HEADFUL_SANDBOX, HEADFUL_TEMPLATE, HEADFUL_TEMPLATE_BUILD, envFor } from '../browsers/image';
import { fingerprintFor } from '../browsers/fingerprint';

// Profiles are sealed under secrets.ts's key.
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
type Call = { orgId: string; method: string; path: string; body?: any; service?: any };
const calls: Call[] = [];
let bootState = 'running';
// How the faked create says the box came up: 'cold-boot', or 'restore' from the template's image.
let via = 'cold-boot';
// Runs inside the faked sandbox create, before it answers: a DELETE that lands
// while the sandbox is still being made.
let duringCreate: ((browserId: string) => Promise<void>) | null = null;
let lastSandbox = '';
let templateId = '';
// Templates a test made besides templateId, removed once their sandboxes are.
const moreTemplates: string[] = [];
// What the in-guest CDP probe answers, and how often it was asked; whether a restored guest's
// CDP proxy listens, and how often that was asked.
let cdpUp = true;
let resumeState = 'running';
let probes = 0;
let listening = true;
let switchesSeen = true;   // whether the running Chromium carries a quick managed proxy's switches
let listens = 0;
// The template builds the browsers module started, with the templates route each
// went to: each lands a `building` row of its name, as the real route does.
const builds: { route: string; body: any; id: string }[] = [];

// The sandbox layer as the browsers module sees it: create lands a row with the
// private port-3000 exposure the real create writes; delete tombstones it.
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  // `service`: the reserved metadata only an in-process service may set, which
  // the real create adds after it strips the caller's (sandboxes.ts serviceMetadataOf).
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body, service });
    if (method === 'POST' && path === '/') {
      const { browser_id: _callerTag, browser_profile_id: _callerProfile, ...callerMeta } = body.metadata ?? {};
      const metadata = { ...callerMeta, ...(service ?? {}) };
      if (duringCreate) { const f = duringCreate; duringCreate = null; await f(metadata.browser_id); }
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: bootState });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...metadata, exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      lastSandbox = id;
      // A create whose hold saw the box running exposes the port and says so.
      return { status: 201, body: { id, state: bootState, via, ...(bootState === 'running' ? { exposed: [{ port: 3000, public: false }] } : {}) } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    // A resume lands the sandbox in `resumeState` (failed-start: its machine did not come back).
    if (method === 'POST' && path.endsWith('/resume')) {
      await pg`UPDATE sandboxes SET state = ${resumeState} WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: resumeState } };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The guest as the profile steps see it: the capture script answers with
// `guestState`, the load script with `loadAnswer`; every other exec is the CDP probe.
let guestState: unknown = { cookies: [], origins: [] };
let loadAnswer = '{"ok":true,"cookies":0,"origins":0}';
// What the in-guest proxy check answers: the exit-IP lookup through the proxy.
let proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
// What a managed proxy's second check answers (proxy.ts EXIT_CHECK_URL): any probe of another URL than the lookup.
let exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
// What a managed proxy's DNS-over-HTTPS resolvers answer through the exit (proxy.ts DOH_PROBE_URLS).
let dohAnswer = '{"ok":true,"status":200,"body":null}';
const isDoh = (url?: string) => !!url && url.includes('/dns-query?dns=');
const guestCalls: { op: string; sandboxId: string; argv?: string[]; path?: string; body?: string; mode?: number }[] = [];
// Whether the in-guest request signer says it intercepts (web_bot_auth creates wait for it).
let wbaReady = true;
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'capture') {
      guestCalls.push({ op: 'capture', sandboxId, argv: cmd });
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, state: guestState }) + '\n' };
    }
    if (cmd[0] === 'node' && cmd[3] === 'load') {
      guestCalls.push({ op: 'load', sandboxId, argv: cmd });
      return { ok: true, exit_code: loadAnswer.includes('"ok":true') ? 0 : 1, stdout: loadAnswer + '\n' };
    }
    // The proxy check through the in-guest forwarder (browsers/proxy.ts applyProxy).
    if (cmd[0] === 'sh' && cmd[2]?.includes('fwd.js probe')) {
      const url = /'([^']+)'$/.exec(cmd[2])?.[1];
      guestCalls.push({ op: 'proxy-probe', sandboxId, argv: cmd, path: url });
      const answer = url === GEO_LOOKUP_URL ? proxyAnswer : isDoh(url) ? dohAnswer : exitCheckAnswer;
      return { ok: true, exit_code: answer.includes('"ok":true') ? 0 : 1, stdout: answer + '\n' };
    }
    // A managed proxy's DNS-over-HTTPS policy (image.ts writeDohPolicyCmd).
    if (cmd[0] === 'sh' && cmd[3] === 'doh-policy') { guestCalls.push({ op: 'doh-policy', sandboxId, argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    // The proxy's other guest steps: wait for the forwarder, hand its config to nobody, restart Chromium.
    if (cmd[0] === 'sh' && /pt-browser-launch|chromium\*/.test(cmd[2] ?? '')) { guestCalls.push({ op: 'sh', sandboxId, argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('wba-ready')) {
      guestCalls.push({ op: 'wba-ready', sandboxId, argv: cmd });
      return { ok: true, exit_code: wbaReady ? 0 : 1, stdout: '' };
    }
    // A quick managed proxy's check that Chromium carries its switches (proxy.ts switchesInForceCmd).
    if (cmd[0] === 'sh' && cmd[2]?.includes('*--disable-quic*')) {
      guestCalls.push({ op: 'switch-check', sandboxId, argv: cmd });
      return { ok: true, exit_code: switchesSeen ? 0 : 1, stdout: '' };
    }
    // A restored create's check that the CDP proxy listens (image.ts proxyListeningCmd).
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) {
      listens++;
      return { ok: true, exit_code: listening ? 0 : 1, stdout: '' };
    }
    probes++;
    return cdpUp
      ? { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' }
      : { ok: true, exit_code: 1, stdout: '' };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array, mode?: number) => {
    guestCalls.push({ op: 'write', sandboxId, path, body: new TextDecoder().decode(body), mode });
  },
  deletePath: async (sandboxId: string, path: string) => { guestCalls.push({ op: 'delete', sandboxId, path }); return { ok: true }; },
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  const build = (route: string) => async (c: any) => {
    const body = await c.req.json();
    const id = await makeTemplate(pg);
    await pg`UPDATE templates SET name = ${body.name}, org_id = NULL, state = 'building' WHERE id = ${id}`;
    builds.push({ route, body, id });
    return c.json({ id, state: 'building' }, 202);
  };
  return { templatesRoute: new H().post('/from-image', build('/from-image')).post('/from-spec', build('/from-spec')) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { GEO_LOOKUP_URL, EXIT_CHECK_URL, DOH_PROBE_URLS } = await import('../browsers/proxy');
const { writeDohPolicyCmd } = await import('../browsers/image');
const { K, loadConfig, resetConfig, setConfig } = await import('../config');

function appAs(orgId: string, scopes?: string[], role = 'org') {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role, ...(scopes ? { scopes } : {}) }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const call = async (orgId: string, method: string, path: string, body?: unknown, scopes?: string[]) => {
  const res = await appAs(orgId, scopes).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, body: await res.json() as any };
};
const setFlag = async (on: boolean) => { await setConfig(K.BROWSERS_ENABLED, on, 'browsers.int.test'); await loadConfig(); };

let orgA = '';
let orgB = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await setFlag(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  for (const t of [templateId, ...moreTemplates]) await pg`DELETE FROM templates WHERE id = ${t}`;
  await pg.end();
});

dbTest('off: every /v1/browsers route is a 404 before any handler runs', async () => {
  await setFlag(false);
  for (const [m, p] of [['GET', '/v1/browsers'], ['POST', '/v1/browsers'], ['GET', '/v1/browsers/brw_x'],
    ['GET', '/v1/browsers/profiles'], ['POST', '/v1/browsers/profiles']] as const) {
    const r = await call(orgA, m, p, m === 'POST' ? {} : undefined);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'no such route', code: 'not_found' });
  }
});

dbTest('a fingerprint follows the caller\'s country, false sends none of it, and a bad one is a 400 before any sandbox', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const de = await call(orgA, 'POST', '/v1/browsers', { name: 'fp-de', fingerprint: { country: 'DE' } });
  expect(de.status).toBe(201);
  expect(calls[0].body.envVars.PT_BROWSER_TZ).toBe('Europe/Berlin');
  expect(calls[0].body.envVars.PT_BROWSER_LANG).toBe('de-DE');
  calls.length = 0;
  const none = await call(orgA, 'POST', '/v1/browsers', { name: 'fp-none', fingerprint: false });
  expect(none.status).toBe(201);
  // Only the env that releases a browser restored from the template's image.
  // No fingerprint: only the release line, with the sum of the lines it sends (image.ts ENV_COMPLETE_WAIT).
  expect(calls[0].body.envVars).toEqual(withEnvSum({ PT_BROWSER_START: '1' }));
  expect(calls[0].body.envVars.PT_BROWSER_START).toBe('2');
  calls.length = 0;
  for (const fingerprint of [{ country: 'XX' }, { timezone: 'Mars/Base' }, { platform: 'beos' }, { extra: 1 }, true]) {
    const bad = await call(orgA, 'POST', '/v1/browsers', { fingerprint });
    expect(bad.status).toBe(400);
  }
  expect(calls).toHaveLength(0);
  for (const b of [de, none]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
});

dbTest('another org cannot read, pause, mint for or delete a browser', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const created = await call(orgA, 'POST', '/v1/browsers', { name: 'mine' });
  expect(created.status).toBe(201);
  expect(created.body.status).toBe('running');
  expect(created.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
  // The create exposed the port while running: no second round trip for it.
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /']);
  // The current image takes the fingerprint, drawn from the browser (no profile), and the env
  // that releases a browser restored from its image.
  const env = calls[0].body.envVars;
  expect(Object.keys(env).sort()).toEqual(['PT_BROWSER_ACCEPT_LANG', 'PT_BROWSER_FP', 'PT_BROWSER_LANG', 'PT_BROWSER_SCREEN', 'PT_BROWSER_START', 'PT_BROWSER_SUM', 'PT_BROWSER_TZ', 'PT_BROWSER_UA', 'PT_BROWSER_WINDOW', 'PT_BROWSER_WINDOW_POS']);
  // The sum is of exactly these lines: the guest exports them only once the file it reads matches.
  const { PT_BROWSER_SUM: _sum, ...rest } = env;
  expect(withEnvSum(rest).PT_BROWSER_SUM).toBe(env.PT_BROWSER_SUM);
  expect(env.PT_BROWSER_START).toBe('2');
  expect(env.PT_BROWSER_UA).not.toContain('Headless');
  expect(JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString())).toEqual(fingerprintFor(created.body.id));
  const id = created.body.id;

  calls.length = 0;
  expect((await call(orgB, 'GET', `/v1/browsers/${id}`)).status).toBe(404);
  expect((await call(orgB, 'POST', `/v1/browsers/${id}/pause`)).status).toBe(404);
  expect((await call(orgB, 'POST', `/v1/browsers/${id}/cdp-url`, {})).status).toBe(404);
  expect((await call(orgB, 'DELETE', `/v1/browsers/${id}`)).status).toBe(404);
  expect((await call(orgB, 'GET', '/v1/browsers')).body.total).toBe(0);
  // Nothing reached the sandbox layer on org B's behalf.
  expect(calls).toEqual([]);

  const mine = await call(orgA, 'GET', `/v1/browsers/${id}`);
  expect(mine.status).toBe(200);
  expect(mine.body.status).toBe('running');
}, 20_000);

dbTest('a browser restored from the template image is handed out without waiting for Chromium; a cold boot waits', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    // Restored: once its proxy listens, which holds a client until Chromium answers, the create
    // answers, and no CDP probe runs in the guest beside the Chromium that is starting.
    via = 'restore'; cdpUp = false; probes = 0; listens = 0;
    const warm = await call(orgA, 'POST', '/v1/browsers', { name: 'warm' });
    expect(warm.status).toBe(201);
    expect(warm.body.status).toBe('running');
    expect(warm.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    expect(listens).toBe(1);
    await Bun.sleep(50);
    expect(probes).toBe(0);
    // Restored, but its proxy does not listen: the create waits for Chromium as a cold one does.
    via = 'restore'; cdpUp = true; probes = 0; listens = 0; listening = false;
    const slow = await call(orgA, 'POST', '/v1/browsers', { name: 'slow' });
    expect(slow.status).toBe(201);
    expect(listens).toBe(1);
    expect(probes).toBeGreaterThanOrEqual(1);
    // Cold: the create answers only once Chromium does, and never asks for the listener.
    via = 'cold-boot'; cdpUp = true; probes = 0; listens = 0; listening = true;
    const cold = await call(orgA, 'POST', '/v1/browsers', { name: 'cold' });
    expect(cold.status).toBe(201);
    expect(probes).toBeGreaterThanOrEqual(1);
    expect(listens).toBe(0);
    for (const b of [warm, slow, cold]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
  } finally { via = 'cold-boot'; cdpUp = true; listening = true; }
});

// The mark a read's probe (or a resume) writes once Chromium answers. A restored create runs no
// probe of its own (service.ts initialize), so it never writes it.
const answeredAt = async (id: string) =>
  (await pg`SELECT chromium_answered_at FROM browsers WHERE id = ${id}`)[0]?.chromium_answered_at ?? null;

dbTest('a restored browser whose Chromium has not answered yet reads starting and mints a CDP URL; once it answered, a dead one is unresponsive', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    // Handed out before Chromium answers, and Chromium is still coming up: nothing restarted.
    via = 'restore'; cdpUp = false;
    const idem = `warm-starting-${Date.now()}`;
    const create = async () => {
      const res = await appAs(orgA).request('/v1/browsers', {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': idem }, body: JSON.stringify({ name: 'warm-starting' }),
      });
      return { status: res.status, body: await res.json() as any };
    };
    const made = await create();
    expect(made.status).toBe(201);
    expect(made.body.status).toBe('running');
    const id = made.body.id;
    await Bun.sleep(50);   // no probe runs at create
    expect(await answeredAt(id)).toBeNull();

    const early = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(early.status).toBe(200);
    expect(early.body.status).toBe('starting');
    expect(early.body.last_error).toBeNull();
    // The guest's proxy holds the client until Chromium answers, so the URL is minted now.
    const mint = await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {});
    expect(mint.status).toBe(200);
    expect(mint.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    // The same create again is the made browser with a URL, not "still running".
    const again = await create();
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(id);
    expect(again.body.status).toBe('starting');
    expect(again.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    // A list never asks the guest: it shows the browser running.
    const listed = await call(orgA, 'GET', '/v1/browsers?limit=200');
    expect(listed.body.rows.find((r: any) => r.id === id).status).toBe('running');

    // Chromium answers once: the read marks it.
    cdpUp = true;
    const up = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(up.body.status).toBe('running');
    expect(await answeredAt(id)).not.toBeNull();

    // From then on, a Chromium that stops answering is unresponsive, as before.
    cdpUp = false;
    const down = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(down.body.status).toBe('unresponsive');
    expect(down.body.last_error).toContain('Chromium is not answering');
    const refused = await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {});
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('browser_not_ready');
    await call(orgA, 'DELETE', `/v1/browsers/${id}`);
  } finally { via = 'cold-boot'; cdpUp = true; }
}, 20_000);

dbTest('a restored browser: the create marks nothing, a read whose probe gets an answer marks Chromium answered, and a Chromium silent past the create\'s wait is unresponsive', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    // No CDP probe runs beside a restored browser's starting Chromium, so the create marks nothing,
    // even with Chromium up.
    via = 'restore'; cdpUp = true; probes = 0;
    const answered = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-answered' });
    expect(answered.status).toBe(201);
    await Bun.sleep(50);
    expect(probes).toBe(0);
    expect(await answeredAt(answered.body.id)).toBeNull();
    // A read asks the guest, and its answer marks Chromium answered: a later silence is a dead
    // Chromium, not a starting one.
    const up = await call(orgA, 'GET', `/v1/browsers/${answered.body.id}`);
    expect(up.body.status).toBe('running');
    expect(await answeredAt(answered.body.id)).not.toBeNull();
    cdpUp = false;
    const dead = await call(orgA, 'GET', `/v1/browsers/${answered.body.id}`);
    expect(dead.body.status).toBe('unresponsive');

    // Never answered, but handed out longer ago than a create waits for Chromium: unresponsive.
    const silent = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-silent' });
    expect(silent.status).toBe(201);
    await Bun.sleep(50);
    expect(await answeredAt(silent.body.id)).toBeNull();
    await pg`UPDATE browsers SET ready_at = now() - interval '91 seconds' WHERE id = ${silent.body.id}`;
    const stuck = await call(orgA, 'GET', `/v1/browsers/${silent.body.id}`);
    expect(stuck.body.status).toBe('unresponsive');
    expect((await call(orgA, 'POST', `/v1/browsers/${silent.body.id}/cdp-url`, {})).status).toBe(503);
    for (const b of [answered, silent]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
  } finally { via = 'cold-boot'; cdpUp = true; }
}, 20_000);

dbTest('a restored browser with a managed proxy is handed out without waiting for Chromium, after its exit check, with no restart', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    via = 'restore'; cdpUp = false; probes = 0; listens = 0; listening = true; guestCalls.length = 0; calls.length = 0;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.21","country":"DE","timezone":"Europe/Berlin"}}';
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-proxy', proxy: { type: 'managed', country: 'de' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    expect(r.body.proxy.exit_ip).toBe('198.51.100.21');
    expect(listens).toBe(1);
    // The exit was checked before the create answered (the lookup, and the DNS-over-HTTPS resolvers
    // beside it); Chromium was neither waited for nor restarted, and its policy was left as the
    // supervisor wrote it from the env.
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && isDoh(g.path)).map((g) => g.path)).toStrictEqual(DOH_PROBE_URLS);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_DOH).toBe('1');
    expect(guestCalls.some((g) => g.op === 'doh-policy')).toBe(false);
    expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
    expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(false);
    expect(guestCalls.filter((g) => g.op === 'switch-check').length).toBe(1);
    // A guest whose env never arrived (a restore's best-effort env write): Chromium runs without the
    // switches, so they go in the old way, a launch file and a restart, with the DNS-over-HTTPS
    // policy written before it.
    guestCalls.length = 0; switchesSeen = false;
    const bare = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-bare', proxy: { type: 'managed', country: 'de' } });
    expect(bare.status).toBe(201);
    expect(guestCalls.find((g) => g.op === 'write' && g.path?.endsWith('/flags'))?.body).toContain('--disable-quic');
    const doh = guestCalls.findIndex((g) => g.op === 'doh-policy');
    const restart = guestCalls.findIndex((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''));
    expect(doh).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(doh);
    expect(guestCalls[doh].argv!.slice(3)).toEqual(writeDohPolicyCmd().slice(3));
    switchesSeen = true;
    await call(orgA, 'DELETE', `/v1/browsers/${bare.body.id}`);
    // A dead exit (no lookup, no resolver, no exit check) still fails the restored create, and
    // nothing is left behind.
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}'; dohAnswer = '{"ok":false,"error":"timeout"}';
    const dead = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-dead', proxy: { type: 'managed', country: 'de' } });
    expect([dead.status, dead.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    // Its failed row would be another file's "the failed browser": this test removes its own.
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'warm-dead'`;
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    via = 'cold-boot'; cdpUp = true; listening = true; switchesSeen = true;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    dohAnswer = '{"ok":true,"status":200,"body":null}';
  }
}, 20_000);

dbTest('a create while the template builds says to wait, without naming it or the operator route', async () => {
  await setFlag(true);
  await pg`UPDATE templates SET state = 'building' WHERE id = ${templateId}`;
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('browser_template_unavailable');
    expect(r.body.error).toBe('Browsers are being set up for this release (a few minutes). Try again in a minute.');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(60);
  } finally {
    await pg`UPDATE templates SET state = 'ready' WHERE id = ${templateId}`;
  }
});

dbTest('a browser read shows how long its create took: ready_at less created_at, on a get and a list', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'timed' });
  expect(r.status).toBe(201);
  const [row] = await pg`SELECT created_at, ready_at FROM browsers WHERE id = ${r.body.id}`;
  const want = new Date(row.ready_at).getTime() - new Date(row.created_at).getTime();
  expect(want).toBeGreaterThanOrEqual(0);
  expect(r.body.started_in_ms).toBe(want);
  const got = await call(orgA, 'GET', `/v1/browsers/${r.body.id}`);
  expect(got.body.started_in_ms).toBe(want);
  const list = await call(orgA, 'GET', '/v1/browsers?limit=50');
  expect(list.body.rows.find((b: any) => b.id === r.body.id)?.started_in_ms).toBe(want);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

dbTest('a failed start deletes its sandbox and the browser ends failed', async () => {
  await setFlag(true);
  bootState = 'failed-start';
  calls.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', {});
  expect(r.status).toBe(500);
  expect(r.body.code).toBe('browser_init_failed');

  const created = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  const [row] = await pg`SELECT id, sandbox_id FROM browsers WHERE org_id = ${orgA} AND failed_at IS NOT NULL`;
  expect(row.sandbox_id).toBeTruthy();
  expect(created.service).toEqual({ browser_id: row.id });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);

  const got = await call(orgA, 'GET', `/v1/browsers/${row.id}`);
  expect(got.body.status).toBe('failed');
  expect(got.body.last_error).toContain('failed to start');
  // It never became ready: no start time.
  expect(got.body.started_in_ms).toBeNull();
}, 20_000);

dbTest('a browser deleted while it starts leaves no sandbox behind', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  let deleted: { status: number; body: any } | null = null;
  duringCreate = async (browserId) => { deleted = await call(orgA, 'DELETE', `/v1/browsers/${browserId}`); };
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'deleted-while-starting' });
  expect(deleted!.status).toBe(200);
  expect(r.status).toBe(404);
  expect(r.body.code).toBe('not_found');

  const sid = lastSandbox;
  const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sid}`;
  expect(sbx.deleted_at).not.toBeNull();
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
}, 20_000);

dbTest('deleting a deleted browser again still removes a sandbox left behind', async () => {
  await setFlag(true);
  bootState = 'running';
  const created = await call(orgA, 'POST', '/v1/browsers', { name: 'leftover' });
  expect(created.status).toBe(201);
  const { id, sandbox_id: sid } = created.body;
  // A browser already marked deleted whose sandbox is still alive (an older
  // build left these behind): DELETE must clean it up, not skip it.
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${id}`;
  calls.length = 0;
  const r = await call(orgA, 'DELETE', `/v1/browsers/${id}`);
  expect(r.status).toBe(200);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
  const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sid}`;
  expect(sbx.deleted_at).not.toBeNull();
}, 20_000);

dbTest('deleting a browser deletes its own sandbox, never another sandbox that carries its id', async () => {
  // A key with browsers:write and nothing on sandboxes deleted every live org
  // sandbox whose metadata named the browser, and a caller could put any
  // browser's id in a sandbox's metadata on create.
  await setFlag(true);
  bootState = 'running';
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'owner' });
  expect(made.status).toBe(201);
  const { id, sandbox_id: own } = made.body;
  const other = await makeSandbox(pg, { orgId: orgA, templateId }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: id, team: 'growth' })} WHERE id = ${other}`;
  calls.length = 0;
  const r = await call(orgA, 'DELETE', `/v1/browsers/${id}`, undefined, ['browsers:write']);
  expect(r.status).toBe(200);
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/${own}`]);
  const [kept] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${other}`;
  expect(kept.deleted_at).toBeNull();
  const [gone] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${own}`;
  expect(gone.deleted_at).not.toBeNull();
}, 20_000);

dbTest('the browser\'s tag rides on the service channel, not in the create body a caller could also send', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'channel' });
  expect(made.status).toBe(201);
  const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(create.service).toEqual({ browser_id: made.body.id });
  expect(create.body.metadata?.browser_id).toBeUndefined();
  const [row] = await pg`SELECT metadata->>'browser_id' AS b FROM sandboxes WHERE id = ${made.body.sandbox_id}`;
  expect(row.b).toBe(made.body.id);
  await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`);
}, 20_000);

dbTest('a browser started from a profile carries the profile on the service channel, which keys its residential exit', async () => {
  await setFlag(true);
  bootState = 'running';
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-key' });
  let made: { status: number; body: any } | null = null;
  try {
    calls.length = 0;
    made = await call(orgA, 'POST', '/v1/browsers', { name: 'from-profile', profile_id: pid });
    expect(made.status).toBe(201);
    const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
    expect(create.service).toEqual({ browser_id: made.body.id, browser_profile_id: pid });
    expect(create.body.metadata?.browser_profile_id).toBeUndefined();
    const [row] = await pg`SELECT metadata->>'browser_profile_id' AS p FROM sandboxes WHERE id = ${made.body.sandbox_id}`;
    expect(row.p).toBe(pid);
  } finally {
    // The saved-profile tests below count this org's profiles.
    if (made?.body?.id) await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 20_000);

dbTest('a browser whose Chromium stops answering reads unresponsive and refuses a CDP URL until it answers again', async () => {
  await setFlag(true);
  bootState = 'running';
  cdpUp = true;
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'oom' });
  expect(made.status).toBe(201);
  const id = made.body.id;
  try {
    cdpUp = false;
    const down = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(down.body.status).toBe('unresponsive');
    expect(down.body.last_error).toContain('Chromium is not answering');

    const mint = await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {});
    expect(mint.status).toBe(503);
    expect(mint.body.code).toBe('browser_not_ready');
    expect(Number(mint.headers.get('retry-after'))).toBeGreaterThanOrEqual(5);
    // Cutting off earlier URLs does not wait on Chromium.
    expect((await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, { rotate: true })).status).toBe(200);

    // A list never asks the guest.
    probes = 0;
    const listed = await call(orgA, 'GET', '/v1/browsers?limit=200');
    expect(listed.body.rows.find((r: any) => r.id === id).status).toBe('running');
    expect(probes).toBe(0);

    cdpUp = true;
    const back = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(back.body.status).toBe('running');
    expect(back.body.last_error).toBeNull();
    expect((await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {})).status).toBe(200);
  } finally {
    cdpUp = true;
  }
}, 20_000);

const PROXY_PASS = 'pr0xy-int-s3cret';

dbTest('a custom proxy: the browser starts on it, and no read, list or row shows its password', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { server: 'socks5://p.example:1080', username: 'alice', password: PROXY_PASS } });
  expect(r.status).toBe(201);
  expect(r.body.proxy).toEqual({ type: 'custom', server: 'socks5://p.example:1080', authenticated: true, exit_ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE' });
  // A custom proxy does not touch the sandbox network.
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.network).toBeUndefined();
  const got = await call(orgA, 'GET', `/v1/browsers/${r.body.id}`);
  const list = await call(orgA, 'GET', '/v1/browsers');
  for (const body of [r.body, got.body, list.body]) expect(JSON.stringify(body)).not.toMatch(/pr0xy-int|alice/);
  expect(got.body.proxy.server).toBe('socks5://p.example:1080');
  const [row] = await pg`SELECT proxy, proxy_enc FROM browsers WHERE id = ${r.body.id}`;
  expect(row.proxy_enc.v).toBe(2);
  expect(JSON.stringify(row)).not.toMatch(/pr0xy-int|alice/);
  // The guest got the forwarder config (credentials only there), the flags and the env.
  const wrote = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));
  expect(JSON.parse(wrote('/upstream.json.new')!.body!)).toMatchObject({ s: 'socks5', h: 'p.example', p: 1080, u: 'alice', w: PROXY_PASS });
  // The fingerprint named no place and the proxy no country: the whole identity follows the exit
  // the check found (DE), Chromium's switches and env and the CDP proxy's fingerprint alike.
  expect(wrote('/flags')!.body!.trim()).toBe('--proxy-server=http://127.0.0.1:18120 --webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic --lang=de-DE --accept-lang=de-DE,de,en-US,en');
  expect(wrote('/env')!.body!.trim()).toBe('TZ=Europe/Berlin LANG=de_DE.UTF-8');
  const created = calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
  const followed = JSON.parse(Buffer.from(wrote('/pt-browser-launch/fp')!.body!.trim(), 'base64').toString());
  expect(followed).toEqual(fingerprintFor(r.body.id, { country: 'DE', timezone: 'Europe/Berlin' }));
  // The same machine, now in Germany: the drawn identity apart from its place is unchanged.
  expect(followed.userAgent).toBe(JSON.parse(Buffer.from(created.PT_BROWSER_FP, 'base64').toString()).userAgent);
  expect(created.PT_BROWSER_TZ).not.toBe('Europe/Berlin');
  // Nothing the guest was asked to run carries the password: it is in the file alone.
  expect(JSON.stringify(guestCalls.filter((g) => g.op !== 'write'))).not.toContain(PROXY_PASS);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

dbTest('the identity follows an exit in Thailand or Kazakhstan, outside the first 33 countries', async () => {
  await setFlag(true);
  try {
    // Kazakhstan is in the fingerprint's table only: the lookup's zone still comes through.
    for (const [cc, zone, lang] of [['TH', 'Asia/Bangkok', 'th'], ['KZ', 'Asia/Aqtobe', 'ru']]) {
      bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
      proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '203.0.113.8', country: cc, timezone: zone } });
      const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { server: 'http://p.example:3128' } });
      expect(r.status).toBe(201);
      expect(r.body.proxy).toMatchObject({ country: cc, timezone: zone, locale: `${lang}-${cc}` });
      const wrote = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));
      expect(wrote('/flags')!.body!.trim()).toBe('--proxy-server=http://127.0.0.1:18120 --webrtc-ip-handling-policy=disable_non_proxied_udp '
        + `--disable-quic --lang=${lang}-${cc} --accept-lang=${lang}-${cc},${lang},en-US,en`);
      expect(wrote('/env')!.body!.trim()).toBe(`TZ=${zone} LANG=${lang}_${cc}.UTF-8`);
      const followed = JSON.parse(Buffer.from(wrote('/pt-browser-launch/fp')!.body!.trim(), 'base64').toString());
      expect(followed).toEqual(fingerprintFor(r.body.id, { country: cc, timezone: zone }));
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
  } finally {
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  }
}, 30_000);

dbTest('a fingerprint that names its place keeps it behind a proxy that exits elsewhere', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  const r = await call(orgA, 'POST', '/v1/browsers', { fingerprint: { country: 'FR' }, proxy: { server: 'http://p.example:3128' } });
  expect(r.status).toBe(201);
  const wrote = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));
  expect(wrote('/flags')!.body!.trim()).toBe('--proxy-server=http://127.0.0.1:18120 --webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
  expect(wrote('/env')!.body!.trim()).toBe('');
  expect(wrote('/pt-browser-launch/fp')).toBeUndefined();
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_TZ).toBe('Europe/Paris');
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

const DE_LOOKUP = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
const fpOf = (b64: string) => JSON.parse(Buffer.from(b64.trim(), 'base64').toString());
const createEnv = () => calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
const launched = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));

// Pixelscan ("timezone spoofed"), Fingerprint ("VPN") and iphey ("location") all flagged this: a
// proxy with a country put the page in a zone drawn at random for that country (America/Los_Angeles)
// while the create answered the exit's (America/New_York). The identity now follows the exit.
dbTest('a proxy with a country: the identity takes the exit\'s timezone inside that country, managed or custom', async () => {
  await setFlag(true);
  try {
    // New York is also the US's main zone, the answer with no lookup at all; Denver and Chicago
    // prove the lookup's zone is the one taken.
    for (const [proxy, zone] of [
      [{ type: 'managed', country: 'US' }, 'America/New_York'],
      [{ type: 'managed', country: 'us' }, 'America/Denver'],
      [{ server: 'http://p.example:3128', country: 'US' }, 'America/Chicago'],
    ] as const) {
      bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
      proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.21', country: 'US', timezone: zone } });
      const r = await call(orgA, 'POST', '/v1/browsers', { proxy });
      expect(r.status).toBe(201);
      // The answer's zone is the page's.
      expect(r.body.proxy).toMatchObject({ country: 'US', timezone: zone, locale: 'en-US' });
      const drawn = fpOf(createEnv().PT_BROWSER_FP);
      expect(drawn).toEqual(fingerprintFor(r.body.id, { country: 'US' }));
      const want = fingerprintFor(r.body.id, { country: 'US', timezone: zone });
      if (drawn.timezone === zone) {
        // Drawn in the exit's zone already: nothing is redrawn and Chromium keeps its identity.
        expect(drawn).toEqual(want);
        expect(launched('/pt-browser-launch/fp')).toBeUndefined();
      } else {
        // Drawn again at the exit before it is handed out; Chromium's env and switches agree.
        expect(fpOf(launched('/pt-browser-launch/fp')!.body!)).toEqual(want);
        expect(launched('/env')!.body!.trim()).toBe(`TZ=${zone} LANG=en_US.UTF-8`);
        expect(launched('/flags')!.body!.trim()).toEndWith('--disable-quic --lang=en-US --accept-lang=en-US,en');
      }
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
    // A country of one zone settles the identity at create: there is nothing to follow.
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = DE_LOOKUP;
    const de = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'de' } });
    expect(de.status).toBe(201);
    expect(fpOf(createEnv().PT_BROWSER_FP)).toEqual(fingerprintFor(de.body.id, { country: 'DE' }));
    expect(launched('/pt-browser-launch/fp')).toBeUndefined();
    expect(de.body.proxy.timezone).toBe('Europe/Berlin');
    await call(orgA, 'DELETE', `/v1/browsers/${de.body.id}`);
  } finally {
    proxyAnswer = DE_LOOKUP;
  }
}, 40_000);

// A managed proxy's switches ride on the create's env and its browser takes the restored path with
// no restart; that must not cost the exit's timezone. A US exit in a zone the browser was not drawn
// in still moves the identity there before the create answers (the launch file and a restart), and
// a profile's browser on that path remembers the zone as on the waited one.
dbTest('a restored browser behind a managed proxy still takes its exit\'s timezone, and its profile remembers it', async () => {
  await setFlag(true);
  bootState = 'running';
  // An empty profile loads nothing, so its browser can take the restored path; it seeds the draw.
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'warm-exit-zone' });
  const zone = ['America/Chicago', 'America/Denver', 'America/Los_Angeles'].find((z) => z !== fingerprintFor(pid, { country: 'US' }).timezone)!;
  try {
    via = 'restore'; cdpUp = false; probes = 0; listens = 0; listening = true; guestCalls.length = 0; calls.length = 0;
    proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.22', country: 'US', timezone: zone } });
    const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    expect(listens).toBe(1);
    expect(createEnv().PT_BROWSER_LAUNCH_FLAGS).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
    expect(fpOf(launched('/pt-browser-launch/fp')!.body!)).toEqual(fingerprintFor(pid, { country: 'US', timezone: zone }));
    expect(launched('/env')!.body!.trim()).toBe(`TZ=${zone} LANG=en_US.UTF-8`);
    expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(true);
    expect(r.body.proxy).toMatchObject({ exit_ip: '198.51.100.22', country: 'US', timezone: zone });
    const [row] = await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`;
    expect(row.exit_zones).toEqual({ 'managed:US': { ip: '198.51.100.22', tz: zone, at: expect.any(Number) } });
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    via = 'cold-boot'; cdpUp = true; listening = true;
    proxyAnswer = DE_LOOKUP;
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 20_000);

// The same exit IP and cookies with another timezone is a strong bot signal, on the login setup the
// docs recommend (a profile and the managed proxy, whose exit is kept per profile). A lookup that
// fails (ipinfo.io rate limits) used to give the US main zone; the profile now keeps its exit's.
dbTest('a profile\'s timezone stays with its exit: a failed lookup keeps the zone the exit last had, a new exit IP takes its own', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-zone' });
  const seeded = fingerprintFor(pid, { country: 'US' }).timezone;
  // Two exit zones the profile is not drawn in, neither the US main zone a failed lookup used to give.
  const [z1, z2] = ['America/Chicago', 'America/Denver', 'America/Los_Angeles'].filter((z) => z !== seeded);
  const ok = (ip: string, tz: string, country = 'US') => JSON.stringify({ ok: true, status: 200, body: { ip, country, timezone: tz } });
  const RATE_LIMITED = '{"ok":true,"status":429,"body":null}';
  /** One create of the profile behind the managed US proxy: the zone its page runs, and the answer's. */
  const create = async (lookup: string) => {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(r.status).toBe(201);
    const relaunch = launched('/pt-browser-launch/fp');
    const page = relaunch ? fpOf(relaunch.body!) : fpOf(createEnv().PT_BROWSER_FP);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return { zone: page.timezone as string, shown: r.body.proxy.timezone as string, page };
  };
  try {
    const first = await create(ok('198.51.100.30', z1));
    expect(first).toMatchObject({ zone: z1, shown: z1 });
    expect(first.page).toEqual(fingerprintFor(pid, { country: 'US', timezone: z1 }));
    const [row] = await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`;
    expect(row.exit_zones).toEqual({ 'managed:US': { ip: '198.51.100.30', tz: z1, at: expect.any(Number) } });
    // The memory is the managed US session's. A managed run that names no country, exiting in the
    // US elsewhere, has no session to remember; a custom proxy exiting in the US has its own.
    // Neither touches the managed US session's zone (the reviewer's sequence: ip1 Chicago, then a
    // no-country run on ip2 Denver, then a rate-limited US run kept Denver).
    for (const [proxy, ip] of [[{ type: 'managed' }, '198.51.100.40'], [{ server: 'http://p.example:3128', country: 'US' }, '198.51.100.41']] as const) {
      guestCalls.length = 0; calls.length = 0;
      proxyAnswer = ok(ip, z2);
      const other = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy });
      expect(other.status).toBe(201);
      expect(other.body.proxy.timezone).toBe(z2);
      await call(orgA, 'DELETE', `/v1/browsers/${other.body.id}`);
    }
    const [sessions] = await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`;
    expect(Object.keys(sessions.exit_zones).sort()).toEqual([expect.stringMatching(/^custom:[0-9a-f]{16}:US$/), 'managed:US']);
    expect(sessions.exit_zones['managed:US']).toMatchObject({ ip: '198.51.100.30', tz: z1 });
    // Rate limited: the same exit keeps its zone, not New York, nor the other runs' zone.
    expect(await create(RATE_LIMITED)).toMatchObject({ zone: z1, shown: z1 });
    // The same IP placed outside the proxy's country: still the zone this exit had.
    expect(await create(ok('198.51.100.30', 'America/Toronto', 'CA'))).toMatchObject({ zone: z1, shown: z1 });
    expect(await create(ok('198.51.100.30', z1))).toMatchObject({ zone: z1, shown: z1 });
    // The provider replaced the exit: the new IP's zone, kept from then on.
    expect(await create(ok('198.51.100.31', z2))).toMatchObject({ zone: z2, shown: z2 });
    expect(await create(RATE_LIMITED)).toMatchObject({ zone: z2, shown: z2 });
    // A new IP the lookup places in no zone of the country: not another exit's zone, the profile's own.
    expect(await create(ok('198.51.100.32', 'America/Toronto', 'CA'))).toMatchObject({ zone: seeded, shown: seeded });
    // A browser without a profile keeps the zone it was drawn with, and says so.
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = RATE_LIMITED;
    const loose = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' } });
    expect(loose.status).toBe(201);
    expect(launched('/pt-browser-launch/fp')).toBeUndefined();
    expect(loose.body.proxy.timezone).toBe(fpOf(createEnv().PT_BROWSER_FP).timezone);
    await call(orgA, 'DELETE', `/v1/browsers/${loose.body.id}`);
  } finally {
    proxyAnswer = DE_LOOKUP;
    // The saved-profile tests below count this org's profiles.
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 60_000);

// One profile behind a rotating list of custom proxies is one session per host:port. The map is
// capped at 16 sessions on write, custom ones evicted before managed ones and the oldest first, and
// a create reads only its own session, so an oversized map (none can be written now) costs one entry.
dbTest('a profile keeps at most 16 exit sessions: custom ones go first, oldest first; an oversized map reads one entry and is trimmed on the next write', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-cap' });
  const seededZone = fingerprintFor(pid, { country: 'US' }).timezone;
  // The managed session's remembered zone, and a new one: neither the zone the profile is drawn in.
  const [zm, zn] = ['America/Denver', 'America/Los_Angeles', 'America/Chicago'].filter((z) => z !== seededZone);
  const ok = (ip: string, tz: string) => JSON.stringify({ ok: true, status: 200, body: { ip, country: 'US', timezone: tz } });
  type Zones = Record<string, { ip: string; tz: string; at?: number }>;
  const zones = async (): Promise<Zones> => (await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`)[0].exit_zones;
  const customKey = (i: number) => `custom:${String(i).padStart(16, '0')}:US`;
  const create = async (proxy: object, lookup: string) => {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy });
    expect(r.status).toBe(201);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return r.body.proxy.timezone as string;
  };
  try {
    // 15 custom sessions and the managed US one, the managed one the oldest of all.
    const full: Zones = { 'managed:US': { ip: '198.51.100.50', tz: zm, at: 1 } };
    for (let i = 0; i < 15; i++) full[customKey(i)] = { ip: `198.51.100.${60 + i}`, tz: 'America/Chicago', at: 100 + i };
    await pg`UPDATE browser_profiles SET exit_zones = ${pg.json(full)} WHERE id = ${pid}`;
    // A 17th session: the oldest custom one goes; the managed one, older still, stays.
    await create({ server: 'http://p.example:4001', country: 'US' }, ok('198.51.100.90', 'America/Chicago'));
    let z = await zones();
    expect(Object.keys(z)).toHaveLength(16);
    expect(z[customKey(0)]).toBeUndefined();
    expect(z[customKey(1)]).toBeDefined();
    expect(z['managed:US']).toMatchObject({ ip: '198.51.100.50', tz: zm });
    expect(Object.values(z).find((v) => v.ip === '198.51.100.90')!.at).toBeGreaterThan(1_700_000_000);
    // More custom churn: each new endpoint evicts the oldest custom session, never the managed one.
    for (let i = 2; i <= 6; i++) await create({ server: `http://p.example:${4000 + i}`, country: 'US' }, ok(`198.51.100.${90 + i}`, 'America/Chicago'));
    z = await zones();
    expect(Object.keys(z)).toHaveLength(16);
    for (let i = 0; i <= 5; i++) expect(z[customKey(i)]).toBeUndefined();
    expect(z['managed:US']).toMatchObject({ ip: '198.51.100.50', tz: zm });

    // A map of 1,001 sessions written by hand: a create reads its own entry only (a rate-limited
    // lookup keeps the managed session's zone) and writes nothing; its next write trims it to 16.
    const big: Zones = { 'managed:US': { ip: '198.51.100.50', tz: zm, at: 1 } };
    for (let i = 0; i < 1000; i++) big[customKey(i)] = { ip: '203.0.113.1', tz: 'America/Chicago', at: 1000 + i };
    await pg`UPDATE browser_profiles SET exit_zones = ${pg.json(big)} WHERE id = ${pid}`;
    expect(await create({ type: 'managed', country: 'US' }, '{"ok":true,"status":429,"body":null}')).toBe(zm);
    expect(Object.keys(await zones())).toHaveLength(1001);
    expect(await create({ type: 'managed', country: 'US' }, ok('198.51.100.51', zn))).toBe(zn);
    z = await zones();
    expect(Object.keys(z)).toHaveLength(16);
    expect(z['managed:US']).toMatchObject({ ip: '198.51.100.51', tz: zn });
    // The 15 newest custom sessions are the ones kept.
    expect(Object.keys(z).filter((k) => k.startsWith('custom:')).sort())
      .toEqual(Array.from({ length: 15 }, (_, i) => customKey(985 + i)).sort());
  } finally {
    proxyAnswer = DE_LOOKUP;
    // The saved-profile tests below count this org's profiles.
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 90_000);

dbTest('a caller who names a country or a timezone keeps it behind a proxy with a country, and in any region', async () => {
  await setFlag(true);
  try {
    proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.21', country: 'US', timezone: 'America/New_York' } });
    for (const [fingerprint, tz] of [[{ country: 'CA' }, null], [{ timezone: 'America/Los_Angeles' }, 'America/Los_Angeles']] as const) {
      bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
      const r = await call(orgA, 'POST', '/v1/browsers', { fingerprint, proxy: { type: 'managed', country: 'US' } });
      expect(r.status).toBe(201);
      expect(fpOf(createEnv().PT_BROWSER_FP)).toEqual(fingerprintFor(r.body.id, fingerprint));
      if (tz) expect(createEnv().PT_BROWSER_TZ).toBe(tz);
      // Nothing redrawn at the exit. A launch, when there is one, carries the proxy's switches only.
      expect(launched('/pt-browser-launch/fp')).toBeUndefined();
      expect(launched('/env')?.body?.trim() ?? '').toBe('');
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
    // No proxy: the caller's country wins over the region's.
    calls.length = 0;
    const de = await call(orgA, 'POST', '/v1/browsers', { region: 'eu-west', fingerprint: { country: 'DE' } });
    expect(de.status).toBe(201);
    expect(createEnv().PT_BROWSER_TZ).toBe('Europe/Berlin');
    expect(createEnv().PT_BROWSER_LANG).toBe('de-DE');
    await call(orgA, 'DELETE', `/v1/browsers/${de.body.id}`);
  } finally {
    proxyAnswer = DE_LOOKUP;
  }
}, 40_000);

// With no proxy a browser leaves from its host's address. A US desktop on a Scaleway Paris address
// read as spoofed to the same three sites. The zone comes from where the region's hosts are, by
// zone: the same eu-west is Scaleway Paris on Development and Amsterdam on Production. Only the
// timezone moves: the languages stay US English, which agents want.
const egressHosts: string[] = [];
/** Replaces the hosts this file placed: [datacenter tag, zone, pool?], each ready. */
async function placeHosts(...rows: (readonly [string, string, string?])[]) {
  if (egressHosts.length) await pg`DELETE FROM hosts WHERE id = ANY(${egressHosts})`;
  egressHosts.length = 0;
  for (const [region, zone, pool] of rows) {
    const id = `host_egress_${egressHosts.length}_${Date.now()}`;
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v, pool)
             VALUES (${id}, ${region}, ${zone}, '203.0.113.98', 'ready', 0, 0, 0, now(), now(), 0, ${pool ?? 'general'})`;
    egressHosts.push(id);
  }
}
/** One create's env, the browser deleted after. */
async function createdEnv(body: Record<string, unknown>) {
  calls.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', body);
  expect(r.status).toBe(201);
  const env = createEnv();
  const sandboxCalls = calls.map((c) => `${c.method} ${c.path}`);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  return { id: r.body.id as string, env, fp: fpOf(env.PT_BROWSER_FP), sandboxCalls };
}

dbTest('with no proxy, a browser takes the timezone of its region\'s hosts, in US English: Paris on a Development-like eu-west, Amsterdam on a Production-like one', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  // An override this database already had is put back as it was.
  const [prior] = await pg`SELECT value FROM app_config WHERE key = ${K.REGIONS}`;
  try {
    // Development registers its hosts in Scaleway Paris (fr-par / fr-par-2). The region asked for,
    // and with none the template's, as the sandbox create resolves it (nl-ams is a datacenter of eu-west).
    await placeHosts(['fr-par', 'fr-par-2'], ['eu-west', 'fr-par-1']);
    for (const [body, templateRegion] of [[{ region: 'eu-west' }, null], [{}, 'eu-west'], [{}, 'nl-ams']] as const) {
      await pg`UPDATE templates SET region = ${templateRegion} WHERE id = ${templateId}`;
      const { id, env, fp, sandboxCalls } = await createdEnv(body);
      expect(env.PT_BROWSER_TZ).toBe('Europe/Paris');
      expect(env.PT_BROWSER_LANG).toBe('en-US');
      expect(env.PT_BROWSER_ACCEPT_LANG).toBe('en-US,en');
      expect(fp).toEqual(fingerprintFor(id, { timezone: 'Europe/Paris' }));
      // Set at create, in the env: no other sandbox call is made for it.
      expect(sandboxCalls).toEqual(['POST /']);
    }
    await pg`UPDATE templates SET region = NULL WHERE id = ${templateId}`;

    // Production tags its hosts eu-west and they sit in Scaleway Amsterdam. A dedicated pool's host
    // whose zone names no country (Production's fast runner box) never takes a browser: not counted.
    await placeHosts(['eu-west', 'nl-ams-2'], ['eu-west', 'nl-ams-2'], ['eu-west', 'eu-west-1', 'fast']);
    const prod = await createdEnv({ region: 'eu-west' });
    expect(prod.env.PT_BROWSER_TZ).toBe('Europe/Amsterdam');
    expect(prod.env.PT_BROWSER_LANG).toBe('en-US');
    expect(prod.fp).toEqual(fingerprintFor(prod.id, { timezone: 'Europe/Amsterdam' }));

    // Hosts in two countries, a general host whose zone names none, or no hosts at all (eu-west's
    // own datacenter list spans countries): the US default.
    for (const rows of [[['fr-par', 'fr-par-2'], ['eu-west', 'nl-ams-2']], [['eu-west', 'nl-ams-2'], ['eu-west', 'eu-west-1']], []] as const) {
      await placeHosts(...rows);
      const { id, fp } = await createdEnv({ region: 'eu-west' });
      expect(fp).toEqual(fingerprintFor(id));
    }

    // The live map's egress_country wins over the hosts, and only a country the fingerprint knows is taken.
    const regions = (egress: string) => ({
      'eu-west': { label: 'EU West', datacenters: ['eu-west', 'fr-par', 'nl-ams'], egress_country: egress },
      'us-east': { label: 'US East', datacenters: ['us-east'] },
    });
    await expect(setConfig(K.REGIONS, regions('UK'), 'browsers.int.test')).rejects.toThrow(/egress_country: "UK"/);
    await placeHosts(['eu-west', 'nl-ams-2']);
    await setConfig(K.REGIONS, regions('DE'), 'browsers.int.test');
    await loadConfig();
    const over = await createdEnv({ region: 'eu-west' });
    expect(over.env.PT_BROWSER_TZ).toBe('Europe/Berlin');
    expect(over.env.PT_BROWSER_LANG).toBe('en-US');
    expect(over.fp).toEqual(fingerprintFor(over.id, { timezone: 'Europe/Berlin' }));
  } finally {
    if (prior) await setConfig(K.REGIONS, prior.value, 'browsers.int.test');
    else await resetConfig(K.REGIONS, 'browsers.int.test');
    await loadConfig();
    await pg`UPDATE templates SET region = NULL WHERE id = ${templateId}`;
    await placeHosts();
  }
}, 60_000);

dbTest('a profile\'s browser is the same machine in every region: with no proxy it keeps the US default', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'region-stable' });
  try {
    // Hosts that put any other browser in eu-west in Paris's timezone.
    await placeHosts(['fr-par', 'fr-par-2']);
    expect((await createdEnv({ region: 'eu-west' })).env.PT_BROWSER_TZ).toBe('Europe/Paris');
    const seen: any[] = [];
    for (const [body, templateRegion] of [[{ region: 'eu-west' }, null], [{}, 'eu-west'], [{}, null]] as const) {
      await pg`UPDATE templates SET region = ${templateRegion} WHERE id = ${templateId}`;
      seen.push((await createdEnv({ ...body, profile_id: pid })).fp);
    }
    // Seeded by the profile, placed nowhere but the default: every browser of it is one machine.
    for (const fp of seen) expect(fp).toEqual(fingerprintFor(pid));
    expect(seen[0].timezone).toMatch(/^America\//);
  } finally {
    await pg`UPDATE templates SET region = NULL WHERE id = ${templateId}`;
    await placeHosts();
    // The saved-profile tests below count this org's profiles.
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 40_000);

dbTest('a proxy that refuses the password fails the create with proxy_auth_failed and cleans up', async () => {
  await setFlag(true);
  bootState = 'running'; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":false,"code":"proxy_auth_failed","error":"the proxy refused the username and password (407)"}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { server: `http://bob:${PROXY_PASS}@p.example:3128` } });
  expect(r.status).toBe(400);
  expect(r.body.code).toBe('proxy_auth_failed');
  expect(JSON.stringify(r.body)).not.toContain(PROXY_PASS);
  const [row] = await pg`SELECT id, sandbox_id, failed_at, last_error FROM browsers WHERE org_id = ${orgA} ORDER BY created_at DESC LIMIT 1`;
  expect(row.failed_at).toBeTruthy();
  expect(String(row.last_error)).not.toContain(PROXY_PASS);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
  // The credentials are taken back out of the guest.
  expect(guestCalls.some((g) => g.op === 'delete' && g.path?.endsWith('/upstream.json'))).toBe(true);
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
}, 20_000);

dbTest('a malformed proxy is a 400 before any sandbox is made, and never echoes the password', async () => {
  await setFlag(true);
  calls.length = 0;
  for (const proxy of [
    { server: 'ftp://p:1', username: 'u', password: PROXY_PASS },
    { server: `http://u:${PROXY_PASS}@p:1`, username: 'u', password: PROXY_PASS },
    { type: 'managed', country: 'USA' },
    { server: 'http://p:1', username: 'u', password: PROXY_PASS, extra: 1 },
  ]) {
    const r = await call(orgA, 'POST', '/v1/browsers', { proxy });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain(PROXY_PASS);
  }
  expect(calls.some((c) => c.method === 'POST' && c.path === '/')).toBe(false);
});

dbTest('a managed proxy is the sandbox residential proxy, with the geo of its country', async () => {
  await setFlag(true);
  bootState = 'running'; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.20","country":"US","timezone":"America/Chicago"}}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
  expect(r.status).toBe(201);
  const created = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(created.body.network).toEqual({ residential_proxy: { country: 'us' } });
  // On the service channel, which is what makes the sandbox create narrow that residential proxy
  // to the browser's: web traffic only, no bypass (api/network.ts browserResidential, pinned in
  // sandboxes.reserved-metadata.test.ts and residentialProxy.test.ts).
  expect(created.service).toEqual({ browser_id: r.body.id });
  expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.20', country: 'US', timezone: 'America/Chicago', locale: 'en-US' });
  // The fingerprint is on: the proxy's two switches ride on the create's env and Chromium starts
  // with them. A launch file and a restart come only when the exit's zone (Chicago) moves the
  // identity from the zone it was drawn in.
  const env = calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
  expect(env.PT_BROWSER_LAUNCH_FLAGS).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
  expect(env.PT_BROWSER_LAUNCH_FLAGS).not.toContain('--proxy-server');
  const movesZone = fpOf(env.PT_BROWSER_FP).timezone !== 'America/Chicago';
  expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(movesZone);
  expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(movesZone);
  expect(guestCalls.some((g) => g.path?.includes('upstream.json'))).toBe(false);
  // The lookup ran straight out: the host carries it through the residential exit. It answered,
  // so beside the two DNS-over-HTTPS resolvers (asked with it) it was the only request.
  const probes = guestCalls.filter((g) => g.op === 'proxy-probe');
  expect(probes.filter((g) => !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
  expect(probes.filter((g) => isDoh(g.path)).map((g) => g.path)).toStrictEqual(DOH_PROBE_URLS);
  expect(probes.every((g) => g.argv!.join(' ').includes('probe direct'))).toBe(true);
  // Chromium resolves over HTTPS through the exit: the env names the policy, so the supervisor
  // wrote it before Chromium first started with the switches from the same env; the create does
  // not write it under a running Chromium. Only the redraw at the exit's zone restarts Chromium,
  // and the policy goes in before that restart (proxy.ts writeDoh), as in the restored test above.
  expect(created.body.envVars.PT_BROWSER_DOH).toBe('1');
  const doh = guestCalls.findIndex((g) => g.op === 'doh-policy');
  expect(doh > -1).toBe(movesZone);
  if (movesZone) {
    expect(guestCalls.findIndex((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBeGreaterThan(doh);
    expect(guestCalls[doh].argv!.slice(3)).toEqual(writeDohPolicyCmd().slice(3));
  }
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

dbTest('only a managed proxy gets the DNS-over-HTTPS policy: a custom proxy and no proxy keep the system resolver', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  for (const body of [{ proxy: { server: 'http://p.example:3128' } }, {}]) {
    guestCalls.length = 0; calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(201);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_DOH).toBeUndefined();
    expect(guestCalls.some((g) => g.op === 'doh-policy')).toBe(false);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  }
}, 20_000);

dbTest('a managed proxy whose lookup fails starts with no exit IP when a DNS-over-HTTPS resolver answers through the exit', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  // ipinfo.io gives no answer (down, or dropping the connection): a resolver's answer, asked beside
  // the lookup, has proved the exit, so the exit check is not needed.
  for (const lookup of ['{"ok":true,"status":0,"body":null}', '{"ok":false,"code":"proxy_unreachable","error":"cannot connect (ENOTFOUND)"}']) {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    // No zone from the lookup: the page keeps the zone it was drawn with, and the answer says it.
    const drawnZone = fpOf(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_FP).timezone;
    expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: null, country: 'US', timezone: drawnZone, locale: 'en-US' });
    // The lookup gets its 3 tries, cut off at 4, 6 and 8 s (proxy.ts LOOKUP_TRIES_S), straight out.
    const probes = guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path));
    expect(probes.map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_LOOKUP_URL]);
    expect(probes.map((g) => g.argv![2].split(' ').slice(0, 5).join(' '))).toStrictEqual(['4', '6', '8'].map((s) => `exec timeout -k 1 ${s}`));
    expect(probes.every((g) => g.argv!.join(' ').includes('probe direct'))).toBe(true);
    // The proxy's switches were in the create's env; nothing is written and Chromium is not restarted.
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_LAUNCH_FLAGS).toContain('--disable-quic');
    expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  }
  // ipinfo.io refuses residential addresses: its 403 crossed the exit, so nothing else is asked.
  guestCalls.length = 0;
  proxyAnswer = '{"ok":true,"status":403,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
  expect(r.status).toBe(201);
  expect(r.body.proxy.exit_ip).toBeNull();
  expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
}, 30_000);

dbTest('a managed exit that reaches neither DNS-over-HTTPS resolver fails the create, rather than hand out a browser that resolves no name', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.20","country":"US","timezone":"America/Chicago"}}';
  dohAnswer = '{"ok":true,"status":0,"body":null}';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'no-doh', proxy: { type: 'managed', country: 'us' } });
    expect([r.status, r.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(r.body.error).toContain('reaches neither DNS-over-HTTPS resolver');
    expect(guestCalls.filter((g) => isDoh(g.path)).length).toBe(6);
    expect(guestCalls.some((g) => g.op === 'doh-policy' || (g.op === 'write' && g.path?.endsWith('/flags')))).toBe(false);
    const [row] = await pg`SELECT sandbox_id, failed_at FROM browsers WHERE org_id = ${orgA} AND name = 'no-doh'`;
    expect(row.failed_at).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'no-doh'`;
  } finally {
    dohAnswer = '{"ok":true,"status":200,"body":null}';
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  }
}, 30_000);

dbTest('a managed proxy whose exit answers nothing fails the create with proxy_exit_unreachable and cleans up', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  // The host takes the guest's connect and closes it: the residential exit carries nothing.
  proxyAnswer = '{"ok":true,"status":0,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  dohAnswer = '{"ok":true,"status":0,"body":null}';
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'dead-exit', proxy: { type: 'managed', country: 'us' } });
  dohAnswer = '{"ok":true,"status":200,"body":null}';
  expect(r.status).toBe(500);
  expect(r.body.code).toBe('proxy_exit_unreachable');
  expect(r.body.error).toContain('residential exit carries no connection');
  expect(r.body.error).toEndWith('Create the browser again for a new exit');
  expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_LOOKUP_URL, EXIT_CHECK_URL]);
  // Chromium was never restarted on it.
  expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
  expect(guestCalls.some((g) => g.op === 'doh-policy')).toBe(false);
  const [row] = await pg`SELECT id, sandbox_id, failed_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'dead-exit'`;
  expect(row.failed_at).toBeTruthy();
  expect(String(row.last_error)).toContain('residential exit carries no connection');
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
  const [sbx] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${row.sandbox_id}`;
  expect(sbx.deleted_at).toBeTruthy();
  const got = await call(orgA, 'GET', `/v1/browsers/${row.id}`);
  expect(got.body.status).toBe('failed');
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
}, 30_000);

dbTest('a dead exit on a browser from a saved profile says the profile keeps that exit, not "create again"', async () => {
  // Browsers from one profile share its residential session (residentialSessionId), so creating
  // again from the same profile reaches the same exit until the provider replaces it.
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'dead-exit-profile' });
  proxyAnswer = '{"ok":true,"status":0,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  // A resolver that answers proves the exit (proxy.ts DOH_PROBE_URLS): none does on a dead exit.
  dohAnswer = '{"ok":true,"status":0,"body":null}';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'dead-exit-from-profile', profile_id: pid, proxy: { type: 'managed', country: 'us' } });
    expect([r.status, r.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(r.body.error).toContain('residential exit carries no connection');
    expect(r.body.error).toContain('Browsers from one saved profile share its exit until the provider replaces it');
    expect(r.body.error).toContain('without profile_id');
    expect(r.body.error).not.toContain('Create the browser again for a new exit');
    const [row] = await pg`SELECT failed_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'dead-exit-from-profile'`;
    expect(row.failed_at).toBeTruthy();
    expect(String(row.last_error)).toContain('share its exit');
  } finally {
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    dohAnswer = '{"ok":true,"status":200,"body":null}';
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 30_000);

dbTest('after an upgrade changes the recipe, creates use the previous template and build the current one once', async () => {
  await setFlag(true);
  bootState = 'running';
  await pg`UPDATE templates SET name = 'steel-browser-9ba1a6d6-00000000' WHERE id = ${templateId}`;
  try {
    builds.length = 0;
    calls.length = 0;
    for (const n of [1, 2]) {
      const r = await call(orgA, 'POST', '/v1/browsers', { name: `upgrade-${n}` });
      expect(r.status).toBe(201);
      await Bun.sleep(200); // the build starts in the background
    }
    const creates = calls.filter((c) => c.method === 'POST' && c.path === '/');
    expect(creates.map((c) => c.body.template)).toEqual([templateId, templateId]);
    // The previous image reads its profile path and flags from the sandbox env.
    for (const c of creates) {
      expect(c.body.envVars).toEqual(envFor('steel-browser-9ba1a6d6-00000000'));
      expect(c.body.envVars.CHROME_USER_DATA_DIR).toBe('/var/lib/platinum-browser/profile');
    }
    // Once: the first build's row stops the second create from starting another.
    expect(builds.map((b) => [b.route, b.body])).toEqual([['/from-spec', BROWSER_TEMPLATE_BUILD]]);

    // A failed build is not retried at once; one older than the retry interval is.
    await pg`UPDATE templates SET state = 'failed' WHERE id = ${builds[0].id}`;
    expect((await call(orgA, 'POST', '/v1/browsers', { name: 'upgrade-3' })).status).toBe(201);
    await Bun.sleep(200);
    expect(builds.length).toBe(1);
    await pg`UPDATE templates SET created_at = now() - interval '11 minutes' WHERE id = ${builds[0].id}`;
    expect((await call(orgA, 'POST', '/v1/browsers', { name: 'upgrade-4' })).status).toBe(201);
    await Bun.sleep(200);
    expect(builds.length).toBe(2);
  } finally {
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE} WHERE id = ${templateId}`;
  }
}, 20_000);


dbTest('a headful create runs on the headful template alone and reads back headful', async () => {
  await setFlag(true);
  bootState = 'running';
  // No headful template yet: the create waits (the headless one does not stand in for it), told
  // plainly, an admin as much as anyone, and starts the headful build itself.
  calls.length = 0;
  builds.length = 0;
  for (const role of ['org', 'admin']) {
    const res = await appAs(orgA, undefined, role).request('/v1/browsers', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ headful: true }),
    });
    const none = await res.json() as any;
    expect(res.status).toBe(503);
    expect(none.code).toBe('browser_template_unavailable');
    expect(none.error).toBe('Headful browsers are being set up for this release (a few minutes). Try again in a minute.');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(60);
    await Bun.sleep(200); // the build starts in the background
  }
  expect(calls).toEqual([]);
  // Once: the first create's building row stops the second from starting another.
  expect(builds.map((b) => b.body)).toEqual([HEADFUL_TEMPLATE_BUILD]);

  // The build it started finishes, and the next headful create runs on it.
  const headfulId = builds[0].id;
  moreTemplates.push(headfulId);
  builds.length = 0;
  await pg`UPDATE templates SET state = 'ready' WHERE id = ${headfulId}`;
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'headful', headful: true });
  expect(r.status).toBe(201);
  expect(r.body.headful).toBe(true);
  const plain = await call(orgA, 'POST', '/v1/browsers', { name: 'headless' });
  expect(plain.status).toBe(201);
  expect(plain.body.headful).toBe(false);
  const creates = calls.filter((c) => c.method === 'POST' && c.path === '/');
  expect(creates.map((c) => c.body.template)).toEqual([headfulId, templateId]);
  expect(creates[0].body).toMatchObject({ cpu: HEADFUL_SANDBOX.cpu, ram_mb: HEADFUL_SANDBOX.ram_mb, disk_gb: HEADFUL_SANDBOX.disk_gb });
  // The headful fingerprint is the display's: its screen, a top bar's work area, and the window maximized below it.
  const headfulFp = JSON.parse(Buffer.from(creates[0].body.envVars.PT_BROWSER_FP, 'base64').toString());
  expect([headfulFp.screen, headfulFp.workArea, headfulFp.window]).toEqual([{ width: 1920, height: 1080 }, { top: 32, bottom: 0 }, { width: 1920, height: 1048 }]);
  expect(creates[1].body).toMatchObject({ cpu: BROWSER_SANDBOX.cpu, ram_mb: BROWSER_SANDBOX.ram_mb, disk_gb: BROWSER_SANDBOX.disk_gb });

  expect((await call(orgA, 'GET', `/v1/browsers/${r.body.id}`)).body.headful).toBe(true);
  const list = (await call(orgA, 'GET', '/v1/browsers')).body.rows as any[];
  expect(list.find((b) => b.id === r.body.id)?.headful).toBe(true);
  expect(list.find((b) => b.id === plain.body.id)?.headful).toBe(false);
  for (const b of [r.body, plain.body]) expect((await call(orgA, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
}, 20_000);

dbTest('the operator builds the headful template with {"headful": true}, once', async () => {
  await setFlag(true);
  const asAdmin = async (body?: unknown) => {
    const res = await appAs(orgA, undefined, 'admin').request('/v1/browsers/template', {
      method: 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as any };
  };
  builds.length = 0;
  // Out of the way for this test: a ready headful template another test made.
  const moved = `${HEADFUL_TEMPLATE}-moved`;
  await pg`UPDATE templates SET name = ${moved} WHERE name = ${HEADFUL_TEMPLATE} AND org_id IS NULL`;
  try {
    expect((await call(orgA, 'POST', '/v1/browsers/template', { headful: true })).status).toBe(403);
    expect((await asAdmin({ headful: 'yes' })).status).toBe(400);
    const first = await asAdmin({ headful: true });
    expect(first.status).toBe(202);
    expect(builds.map((b) => [b.route, b.body])).toEqual([['/from-image', HEADFUL_TEMPLATE_BUILD]]);
    const again = await asAdmin({ headful: true });
    expect(again.body).toMatchObject({ name: HEADFUL_TEMPLATE, state: 'building' });
    // No body is the headless template, as before: already there, nothing built.
    expect((await asAdmin()).body).toMatchObject({ id: templateId, name: BROWSER_TEMPLATE, state: 'ready' });
    expect(builds.length).toBe(1);
  } finally {
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    builds.length = 0;
    await pg`UPDATE templates SET name = ${HEADFUL_TEMPLATE} WHERE name = ${moved} AND org_id IS NULL`;
  }
});

// ── saved profiles ──────────────────────────────────────────────────────────

// What Playwright's storageState() writes.
const PW_STATE = {
  cookies: [
    { name: 'sid', value: 'secret-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'pref', value: 'dark', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: false, secure: false, sameSite: 'Strict' },
  ],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'secret-ls-value' }] }],
};

dbTest('a profile round-trips a Playwright storage state, sealed at rest and invisible to another org', async () => {
  await setFlag(true);
  const made = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'work' });
  expect(made.status).toBe(201);
  expect(made.body.id).toMatch(/^bpf_/);
  expect(made.body.saved_at).toBeNull();
  const pid = made.body.id;
  expect((await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'work' })).body.code).toBe('name_taken');

  const put = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, PW_STATE);
  expect(put.status).toBe(200);
  expect(put.body).toMatchObject({ cookie_count: 2, origins: ['https://app.example.com'] });
  expect(put.body.saved_at).not.toBeNull();
  expect(JSON.stringify(put.body)).not.toContain('secret-');

  const got = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`);
  expect(got.body).toMatchObject({ id: pid, name: 'work', cookie_count: 2 });
  expect(JSON.stringify(got.body)).not.toContain('secret-');
  expect((await call(orgA, 'GET', '/v1/browsers/profiles')).body.total).toBe(1);

  const down = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`);
  expect(down.status).toBe(200);
  expect(down.body).toEqual(PW_STATE);

  const [row] = await pg`SELECT state_enc::text AS enc FROM browser_profiles WHERE id = ${pid}`;
  expect(row.enc).not.toContain('secret-');

  // A read-only key sees the metadata, never the state.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`, undefined, ['browsers:read'])).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`, undefined, ['browsers:read'])).status).toBe(403);

  for (const [m, p, b] of [['GET', `/v1/browsers/profiles/${pid}`], ['GET', `/v1/browsers/profiles/${pid}/state`],
    ['PUT', `/v1/browsers/profiles/${pid}/state`, PW_STATE], ['DELETE', `/v1/browsers/profiles/${pid}`]] as const) {
    expect((await call(orgB, m, p, b)).status).toBe(404);
  }
  expect((await call(orgB, 'GET', '/v1/browsers/profiles')).body.total).toBe(0);
  calls.length = 0;
  const foreign = await call(orgB, 'POST', '/v1/browsers', { profile_id: pid });
  expect(foreign.status).toBe(404);
  expect(calls).toEqual([]);

  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).status).toBe(404);
}, 20_000);

dbTest('a state over the cap or not in the format is refused', async () => {
  await setFlag(true);
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'caps' });
  const huge = { cookies: [], origins: [{ origin: 'https://a.example', localStorage: [{ name: 'k', value: 'x'.repeat(5 * 1024 * 1024) }] }] };
  const over = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, huge);
  expect(over.status).toBe(413);
  expect(over.body.code).toBe('payload_too_large');
  const bad = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { cookies: [{ name: 'a', value: 'b' }] });
  expect(bad.status).toBe(400);
  const badOrigin = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { origins: [{ origin: 'https://a.example/path', localStorage: [] }] });
  expect(badOrigin.status).toBe(400);

  // More origins than a capture keeps, or a load opens in its time: refused, naming the limit.
  // Origins with no items are dropped first, so they do not count.
  const origins = (n: number) => Array.from({ length: n }, (_, i) => ({ origin: `https://s${i}.example`, localStorage: [{ name: 'k', value: 'v' }] }));
  const many = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { origins: origins(1500) });
  expect(many.status).toBe(400);
  expect(many.body.code).toBe('bad_request');
  expect(many.body.error).toContain('1500 origins, over the 400');
  const empties = Array.from({ length: 600 }, (_, i) => ({ origin: `https://e${i}.example`, localStorage: [] }));
  const atCap = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { origins: [...origins(400), ...empties] });
  expect(atCap.status).toBe(200);
  expect(atCap.body.origins.length).toBe(400);
});

dbTest('a create with a missing profile is a 404 before any sandbox is made', async () => {
  await setFlag(true);
  calls.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: 'bpf_missing' });
  expect(r.status).toBe(404);
  expect(r.body.code).toBe('not_found');
  expect(calls).toEqual([]);
});

dbTest('save-profile captures a running browser; a create with the profile loads it before answering', async () => {
  await setFlag(true);
  bootState = 'running';
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'captured' });
  const source = await call(orgA, 'POST', '/v1/browsers', { name: 'source' });
  expect(source.status).toBe(201);

  guestState = PW_STATE;
  guestCalls.length = 0;
  const saved = await call(orgA, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ id: pid, cookie_count: 2, origins: ['https://app.example.com'] });
  expect(JSON.stringify(saved.body)).not.toContain('secret-');
  expect(guestCalls.map((g) => [g.op, g.sandboxId])).toEqual([['capture', source.body.sandbox_id]]);
  expect(guestCalls[0].argv![4]).toBe('/var/lib/platinum-browser/profile');
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`)).body).toEqual(PW_STATE);

  // A browser whose Chromium is not answering is refused before any capture; the profile keeps its state.
  cdpUp = false;
  guestCalls.length = 0;
  try {
    const refused = await call(orgA, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('browser_not_running');
    expect(guestCalls).toEqual([]);
  } finally { cdpUp = true; }
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`)).body).toEqual(PW_STATE);

  // Another org cannot save into the profile, nor save from this browser.
  expect((await call(orgB, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid })).status).toBe(404);

  guestCalls.length = 0;
  loadAnswer = '{"ok":true,"cookies":2,"origins":1}';
  const started = await call(orgA, 'POST', '/v1/browsers', { name: 'signed-in', profile_id: pid });
  expect(started.status).toBe(201);
  expect(started.body.status).toBe('running');
  const [write, load] = guestCalls;
  expect(write.op).toBe('write');
  expect(write.sandboxId).toBe(started.body.sandbox_id);
  expect(JSON.parse(write.body!)).toEqual(PW_STATE);
  expect(load.op).toBe('load');
  expect(load.argv![4]).toBe(write.path!);

  // A load the guest refuses fails the create cleanly: the browser ends failed, its sandbox deleted.
  loadAnswer = '{"ok":false,"error":"could not open a page of https://app.example.com"}';
  calls.length = 0;
  const failed = await call(orgA, 'POST', '/v1/browsers', { name: 'load-fails', profile_id: pid });
  expect(failed.status).toBe(500);
  expect(failed.body.code).toBe('browser_profile_load_failed');
  const sid = lastSandbox;
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
  const [b] = await pg`SELECT failed_at FROM browsers WHERE sandbox_id = ${sid}`;
  expect(b.failed_at).not.toBeNull();
  loadAnswer = '{"ok":true,"cookies":0,"origins":0}';

  // Deleting the profile leaves the browsers started from it alone.
  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/${started.body.id}`)).body.status).toBe('running');
}, 30_000);

// Web Bot Auth (browsers/webBotAuth.ts): the create option, the token the guest gets, and the
// sign route that token opens, for as long as the browser lives.
dbTest('web_bot_auth: refused with no key; with one, the guest gets a token that signs until the browser is deleted', async () => {
  const { webBotAuthRoute } = await import('../browsers/webBotAuth');
  const { WBA_CONFIG } = await import('../browsers/image');
  const sign = async (token: string, authority = 'shop.example.com') => {
    const res = await webBotAuthRoute.request('/v1/web-bot-auth/sign', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ authority }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const prev = process.env.PT_WEB_BOT_AUTH_KEYS;
  await setFlag(true);
  bootState = 'running';
  try {
    delete process.env.PT_WEB_BOT_AUTH_KEYS;
    calls.length = 0;
    const off = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true });
    expect(off.status).toBe(400);
    expect(off.body.code).toBe('web_bot_auth_unavailable');
    expect(calls).toEqual([]);
    expect((await webBotAuthRoute.request('/.well-known/http-message-signatures-directory')).status).toBe(404);

    process.env.PT_WEB_BOT_AUTH_KEYS = Buffer.alloc(32, 3).toString('base64url');
    guestCalls.length = 0;
    const plain = await call(orgA, 'POST', '/v1/browsers', {});
    expect(plain.status).toBe(201);
    expect(plain.body.web_bot_auth).toBe(false);
    expect(guestCalls.filter((g) => g.op === 'write' || g.op === 'wba-ready')).toEqual([]);

    guestCalls.length = 0;
    const made = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true });
    expect(made.status).toBe(201);
    expect(made.body.web_bot_auth).toBe(true);
    const write = guestCalls.find((g) => g.op === 'write')!;
    expect(write.path).toBe(WBA_CONFIG);
    expect(write.mode).toBe(0o600);
    expect(write.sandboxId).toBe(made.body.sandbox_id);
    const cfg = JSON.parse(write.body!);
    expect(cfg.endpoint).toMatch(/\/v1\/web-bot-auth\/sign$/);
    expect(guestCalls.map((g) => g.op).slice(-2)).toEqual(['write', 'wba-ready']);
    // Only the token's hash is kept.
    const [row] = await pg`SELECT web_bot_auth_token_hash AS h FROM browsers WHERE id = ${made.body.id}`;
    expect(row.h).toMatch(/^[0-9a-f]{64}$/);
    expect(row.h).not.toContain(cfg.token);
    expect((await call(orgA, 'GET', `/v1/browsers/${made.body.id}`)).body.web_bot_auth).toBe(true);

    const ok = await sign(cfg.token);
    expect(ok.status).toBe(200);
    expect(ok.body.headers['Signature-Input']).toMatch(/^sig1=\("@authority" "signature-agent"\);/);
    expect((await sign(cfg.token, 'Not A Host')).status).toBe(400);
    expect((await sign(cfg.token.slice(0, -1) + (cfg.token.endsWith('A') ? 'B' : 'A'))).status).toBe(401);
    expect((await sign('wba_not_a_token')).status).toBe(401);

    expect((await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`)).status).toBe(200);
    expect((await sign(cfg.token)).status).toBe(401);

    // A signer that never says it intercepts fails the create: no browser that sends unsigned.
    wbaReady = false;
    calls.length = 0;
    const failed = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true });
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('browser_web_bot_auth_failed');
    const sid = lastSandbox;
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
    const [f] = await pg`SELECT failed_at FROM browsers WHERE sandbox_id = ${sid}`;
    expect(f.failed_at).not.toBeNull();
  } finally {
    wbaReady = true;
    if (prev === undefined) delete process.env.PT_WEB_BOT_AUTH_KEYS; else process.env.PT_WEB_BOT_AUTH_KEYS = prev;
  }
}, 30_000);

// Deleted while the create waits for Chromium: the create answers 404 at once (the CDP wait sees
// its sandbox gone), not after the whole 90 s wait the edge cut off (e2e 2026-12-03, 3 of 3).
dbTest('a browser deleted while its create waits for Chromium answers 404 at once', async () => {
  cdpUp = false;
  try {
    const t0 = Date.now();
    const pending = call(orgA, 'POST', '/v1/browsers', { name: 'deleted-mid-create' });
    let id: string | undefined;
    for (let i = 0; i < 100 && !id; i++) {
      const [row] = await pg`SELECT id FROM browsers WHERE org_id = ${orgA} AND name = 'deleted-mid-create' AND sandbox_id IS NOT NULL AND deleted_at IS NULL`;
      id = row?.id;
      if (!id) await Bun.sleep(50);
    }
    expect(id).toBeDefined();
    expect((await call(orgA, 'DELETE', `/v1/browsers/${id}`)).status).toBe(200);
    const r = await pending;
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    expect(Date.now() - t0).toBeLessThan(15_000);
  } finally { cdpUp = true; }
}, 30_000);

// A resume whose machine does not come back: 500 browser_failed (readable through the edge, which
// swaps 502/504 bodies), and the browser reads failed, not 'still running'.
dbTest('a resume whose sandbox fails to start answers browser_failed and the browser reads failed', async () => {
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'resume-fails' });
  expect(made.status).toBe(201);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${made.body.sandbox_id}`;
  resumeState = 'failed-start';
  try {
    const r = await call(orgA, 'POST', `/v1/browsers/${made.body.id}/resume`);
    expect([r.status, r.body.code]).toEqual([500, 'browser_failed']);
    expect(r.body.error).toContain('Delete it and create a new one');
    expect((await call(orgA, 'GET', `/v1/browsers/${made.body.id}`)).body.status).toBe('failed');
  } finally {
    resumeState = 'running';
    await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`);
  }
}, 120_000);
