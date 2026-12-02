// Which residential provider serves a sandbox, against real rows and the real
// create: the grant re-check (residentialGrants) picks the first healthy
// configured provider, records it on the sandbox, keeps the sandbox there across
// refreshes while it is healthy, moves it when it is not, and follows the
// operator's per-org provider. A caller's metadata cannot pick one.
//
// Run:
//   DATABASE_URL=... bun test src/residentialProvider.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { applyCreditAdjustment } from './credits';
import { K, loadConfig, setConfig } from './config';
import { residentialGrants } from './residentialGrants';
import { sandboxesRoute } from './api/sandboxes';

const ENV = [
  'RESIDENTIAL_PROXY_PROVIDERS', 'RESIDENTIAL_PROXY_PROVIDER', 'IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD',
  'BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const ZONE_PASSWORD = 'brd-zone-secret-int';
const ACTOR = 'residentialProvider.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
let overridesBefore: any[] = [];

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_resi_provider', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const create = async (metadata?: Record<string, unknown>) => {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2,
      network: { residential_proxy: { country: 'us' } },
      ...(metadata ? { metadata } : {}),
    }),
  });
  const json = await res.json() as any;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json.id as string;
};
const providerOfUrl = (url: string) => ({ 'brd.superproxy.io': 'brightdata', 'geo.iproyal.com': 'iproyal' } as Record<string, string>)[new URL(url).hostname];
const grant = async (id: string, healthy: (n: string) => boolean = () => true) => {
  const g = await residentialGrants(HOST, [id], healthy);
  expect(g.map((x) => x.sandboxId)).toEqual([id]);
  return g[0]!.url;
};
const recorded = async (id: string) =>
  ((await pg!`SELECT metadata->>'residentialProvider' AS p FROM sandboxes WHERE id = ${id}`)[0]?.p ?? null) as string | null;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, {
    RESIDENTIAL_PROXY_PROVIDERS: 'brightdata,iproyal',
    IPROYAL_PROXY_USERNAME: 'resiuser', IPROYAL_PROXY_PASSWORD: 'resipass',
    BRIGHTDATA_CUSTOMER_ID: 'hl_int', BRIGHTDATA_ZONE: 'resi', BRIGHTDATA_ZONE_PASSWORD: ZONE_PASSWORD,
  });
  pg = intPg();
  overridesBefore = await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  await applyCreditAdjustment({
    orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase',
    idempotencyKey: `purchase:resi-provider:${ORG}`, actorType: 'stripe',
  });
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  if (!pg) return;
  if (overridesBefore.length) await setConfig(K.ORG_OVERRIDES, overridesBefore[0].value, ACTOR).catch(() => {});
  else await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`.catch(() => {});
  await loadConfig().catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('the first healthy provider serves a sandbox and is recorded; refreshes keep it; a failure moves it once', async () => {
  const id = await create();
  expect(await recorded(id)).toBeNull();

  const first = await grant(id);
  expect(providerOfUrl(first)).toBe('brightdata');
  expect(await recorded(id)).toBe('brightdata');
  // The credential is in the answer, never on the row.
  const [row] = await pg!`SELECT metadata::text AS m FROM sandboxes WHERE id = ${id}`;
  expect(row.m).not.toContain(ZONE_PASSWORD);
  // Grant refreshes while healthy: the same URL, the same session.
  for (let i = 0; i < 3; i++) expect(await grant(id)).toBe(first);

  // Bright Data unhealthy: the next refresh moves the sandbox, and records it.
  const brightdataDown = (n: string) => n !== 'brightdata';
  const moved = await grant(id, brightdataDown);
  expect(providerOfUrl(moved)).toBe('iproyal');
  expect(await recorded(id)).toBe('iproyal');

  // Bright Data back: the sandbox stays where it went; a new one starts on Bright Data.
  for (let i = 0; i < 3; i++) expect(await grant(id)).toBe(moved);
  expect(await recorded(id)).toBe('iproyal');
  const other = await create();
  expect(providerOfUrl(await grant(other))).toBe('brightdata');
});

dbTest('a caller\'s metadata cannot pick the provider', async () => {
  const id = await create({ residentialProvider: 'iproyal', team: 'growth' });
  const [row] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${id}`;
  expect(row.metadata.residentialProvider).toBeUndefined();
  expect(row.metadata.team).toBe('growth');
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
});

dbTest('the operator\'s per-org provider wins while healthy, and the order takes over when it is not', async () => {
  const id = await create();
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
  await setConfig(K.ORG_OVERRIDES, { ...(overridesBefore[0]?.value ?? {}), [ORG]: { residentialProvider: 'iproyal' } }, ACTOR);
  await loadConfig();
  expect(providerOfUrl(await grant(id))).toBe('iproyal');
  expect(await recorded(id)).toBe('iproyal');
  // The override's provider unhealthy: the order's first healthy one.
  expect(providerOfUrl(await grant(id, (n) => n !== 'iproyal'))).toBe('brightdata');
  // A provider this deployment does not configure is ignored.
  await setConfig(K.ORG_OVERRIDES, { ...(overridesBefore[0]?.value ?? {}), [ORG]: { residentialProvider: 'massive' } }, ACTOR);
  await loadConfig();
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
});
