// A browser's sandbox on a static ISP IP, against real rows and the real sandbox create: the
// claim rides the reserved metadata the browsers service sets on the service channel; the
// host's grant (residentialGrants) is the URL of the claimed IP, never a residential session;
// a caller's POST /v1/sandboxes cannot set the key; a released claim is refused; and the
// sandbox's proxy bytes are billed as egress, without the residential surcharge.
//
// The provider is a fake: Bright Data's env keys hold dummies and nothing leaves the process.
//
// Run:
//   DATABASE_URL=... bun test src/residentialIsp.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { residentialGrants } from './residentialGrants';
import { claimIspIp, releaseIspClaim } from './ispPool';
import { ingestNetUsage } from './egressMetering';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';

const ENV = {
  BRIGHTDATA_CUSTOMER_ID: 'hl_fake', BRIGHTDATA_ZONE: 'resi_fake', BRIGHTDATA_ZONE_PASSWORD: 'resi-pass',
  BRIGHTDATA_ISP_ZONE: `isp_e2e_${process.pid}`, BRIGHTDATA_ISP_ZONE_PASSWORD: 'isp-pass', RESIDENTIAL_PROXY_PROVIDERS: 'brightdata',
} as const;
const saved: Record<string, string | undefined> = {};
const ZONE = ENV.BRIGHTDATA_ISP_ZONE;
const MIB = 1024 * 1024;
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const BRW = (n: number) => `brw_01KZ00000000000000000000${String(n).padStart(2, '0')}`;

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_resi_isp', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const body = (metadata?: Record<string, unknown>) => ({
  template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, network: { residential_proxy: { country: 'pt' } }, ...(metadata ? { metadata } : {}),
});
const serviceCreate = async (service: { browser_id: string; browser_isp_claim?: string }) => {
  const res = await internalRequest<any>(auth(), 'POST', '/', body(), undefined, service);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
};
const callerCreate = async (metadata: Record<string, unknown>) => {
  const res = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body(metadata)) });
  const json = await res.json() as any;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json.id as string;
};
const grantOf = async (sandboxId: string) => (await residentialGrants(HOST, [sandboxId]))[0]?.url ?? null;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of Object.keys(ENV)) saved[k] = process.env[k];
  Object.assign(process.env, ENV);
  pg = intPg();
  ORG = await makeOrg(pg, { internal: true });
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  await pg`INSERT INTO isp_pool_ips (id, provider, ip, country, zone) VALUES (${`isp_e2e_${process.pid}`}, 'brightdata', '192.0.2.44', 'pt', ${ZONE})`;
});

afterAll(async () => {
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  if (!pg) return;
  await pg`DELETE FROM isp_claims WHERE ip_id IN (SELECT id FROM isp_pool_ips WHERE zone = ${ZONE})`;
  await pg`DELETE FROM isp_pool_ips WHERE zone = ${ZONE}`;
  await pg`DELETE FROM sandbox_egress_cursor WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandbox_egress_hourly WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('the grant of a browser sandbox with an ISP claim is its IP; a caller cannot set the claim; a released claim is refused', async () => {
  const held = await claimIspIp({ orgId: ORG, country: 'pt', browserId: BRW(1) });
  const isp = await serviceCreate({ browser_id: BRW(1), browser_isp_claim: held.claimId });
  const [{ metadata }] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${isp}`;
  expect(metadata).toMatchObject({ browser_id: BRW(1), browser_isp_claim: held.claimId });
  const url = new URL((await grantOf(isp))!);
  expect(decodeURIComponent(url.username)).toBe(`brd-customer-hl_fake-zone-${ZONE}-ip-192.0.2.44`);
  expect(url.host).toBe('brd.superproxy.io:44445');

  // A caller's create with the same key: stripped, so it is an ordinary residential sandbox.
  const forged = await callerCreate({ browser_id: BRW(2), browser_isp_claim: held.claimId, team: 'growth' });
  const [{ metadata: fm }] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${forged}`;
  expect(fm.browser_isp_claim).toBeUndefined();
  expect(decodeURIComponent(new URL((await grantOf(forged))!).username)).toMatch(/^brd-customer-hl_fake-zone-resi_fake-country-pt-session-glob_[0-9a-f]{16}$/);

  // Released: the browser's grant is refused (its connections fail closed), never a residential exit.
  await releaseIspClaim(held.claimId, 'owner');
  expect(await residentialGrants(HOST, [isp])).toEqual([]);
}, 60_000);

dbTest('an ISP sandbox\'s proxy bytes are egress only; a residential sandbox\'s carry the residential charge', async () => {
  const held = await claimIspIp({ orgId: ORG, country: 'pt', browserId: BRW(3) });
  const isp = await serviceCreate({ browser_id: BRW(3), browser_isp_claim: held.claimId });
  const resi = await callerCreate({ team: 'growth' });
  // What the host reports: nft egress on its own epoch, the upstream's bytes on the residential one.
  await ingestNetUsage(HOST, [
    { sandboxId: isp, epoch: 'e1', egressBytes: 3 * MIB }, { sandboxId: isp, epoch: 'rp1', egressBytes: 0, residentialBytes: 7 * MIB },
    { sandboxId: resi, epoch: 'e1', egressBytes: 3 * MIB }, { sandboxId: resi, epoch: 'rp1', egressBytes: 0, residentialBytes: 7 * MIB },
  ]);
  const hourly = Object.fromEntries((await pg!`SELECT sandbox_id, SUM(bytes)::bigint AS b, SUM(residential_bytes)::bigint AS r
                                                FROM sandbox_egress_hourly WHERE sandbox_id IN ${pg!([isp, resi])} GROUP BY 1`)
    .map((h: any) => [h.sandbox_id, [Number(h.b), Number(h.r)]]));
  expect(hourly).toEqual({ [isp]: [3 * MIB, 0], [resi]: [3 * MIB, 7 * MIB] });
  // The cursor still moved: the same counter reported again bills nothing later either.
  const [{ last }] = await pg!`SELECT residential_last_bytes AS last FROM sandbox_egress_cursor WHERE sandbox_id = ${isp} AND epoch = 'rp1'`;
  expect(Number(last)).toBe(7 * MIB);
}, 60_000);
