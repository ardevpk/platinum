// ISP mode against real Postgres (ispPool.ts, ispSweep.ts), with a fake provider: Bright Data's
// ISP env keys set to dummies (no call ever leaves the process; the sync gets a fake fetch).
//
//   - every browser from one profile gets the same IP; concurrent ones share it;
//   - an IP one org holds is never handed to another, in a matrix of orgs and claims;
//   - a released IP rests for the cooldown against other orgs, not against its last org;
//   - an empty pool refuses with 503 isp_pool_exhausted;
//   - racing claims are settled by the open-claim unique indexes;
//   - the idle sweep, the orphan sweep, reservations, the provider sync and top-up;
//   - one billing event per claimed hour, exactly once;
//   - the host's grant: the URL of the claimed IP, refused once the claim is released.
//
// Each test seeds its own country and its own TEST-NET-3 addresses, so nothing here can claim
// another test's rows.
//
// Run:
//   DATABASE_URL=... bun test src/ispPool.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { chargeMicros } from './meterCharge';
import {
  claimIspIp, ispClaimOf, ispGrantUrls, IspRefusal, openIspClaim, profileIspView, releaseIspClaim, releaseProfileIsp,
  ISP_CLAIM_KEY,
} from './ispPool';
import { billIspClaims, releaseIdleIspClaims, reserveIspIps, syncIspPool } from './ispSweep';

const ACTOR = 'ispPool.int';
const ENV_KEYS = ['BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD', 'BRIGHTDATA_ISP_ZONE',
  'BRIGHTDATA_ISP_ZONE_PASSWORD', 'BRIGHTDATA_API_TOKEN', 'RESIDENTIAL_PROXY_PROVIDERS', 'ISP_AUTO_TOPUP',
  'ISP_POOL_MAX_PER_COUNTRY', 'ISP_TOPUP_BATCH', 'ISP_REUSE_COOLDOWN_DAYS', 'ISP_IDLE_RELEASE_DAYS'] as const;
const savedEnv: Record<string, string | undefined> = {};
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.ISP_IP_PRICE];
// A zone of this run only, so the sync test sees only its own rows.
const ZONE = `isp_int_${process.pid}`;
const SYNC_ZONE = `${ZONE}_sync`;

let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
const orgs: string[] = [];
const profiles: string[] = [];
let ipSeq = 1;

const newOrg = async () => { const o = await makeOrg(pg!); await makeCreditAccount(pg!, o, 100_000_000); orgs.push(o); return o; };
let profileSeq = 0;
const newProfile = async (orgId: string) => {
  // Numbered before the first await, so profiles made at once never share an id.
  const id = `bpf_01KZ${String(profileSeq++).padStart(4, '0')}${process.pid.toString().padStart(8, '0')}AAAAAAAAAA`.slice(0, 30);
  profiles.push(id);
  await pg!`INSERT INTO browser_profiles (id, org_id, name) VALUES (${id}, ${orgId}, ${id})`;
  return id;
};
const brw = (n: number) => `brw_01KZ${String(n).padStart(22, '0')}`;
/** `n` available pool IPs in `country`, each a fresh 203.0.113.x / 198.18.x.y address of this run. */
async function seed(country: string, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = ipSeq++;
    const ip = `198.18.${Math.floor(k / 250)}.${(k % 250) + 1}`;
    const id = `isp_int_${process.pid}_${k}`;
    await pg!`INSERT INTO isp_pool_ips (id, provider, ip, country, zone) VALUES (${id}, 'brightdata', ${ip}, ${country}, ${ZONE})`;
    out.push(ip);
  }
  return out;
}
const refusal = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { if (e instanceof IspRefusal) return { status: e.status, code: e.code }; throw e; }
  return null;
};
const openClaimsOn = async (ip: string) =>
  pg!`SELECT c.org_id FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id WHERE p.ip = ${ip} AND p.zone = ${ZONE} AND c.released_at IS NULL`;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  Object.assign(process.env, {
    BRIGHTDATA_CUSTOMER_ID: 'hl_fake', BRIGHTDATA_ZONE: 'resi_fake', BRIGHTDATA_ZONE_PASSWORD: 'resi-pass',
    BRIGHTDATA_ISP_ZONE: ZONE, BRIGHTDATA_ISP_ZONE_PASSWORD: 'isp-pass', BRIGHTDATA_API_TOKEN: 'tok-fake',
    RESIDENTIAL_PROXY_PROVIDERS: 'brightdata',
  });
  for (const k of ['ISP_AUTO_TOPUP', 'ISP_POOL_MAX_PER_COUNTRY', 'ISP_TOPUP_BATCH', 'ISP_REUSE_COOLDOWN_DAYS', 'ISP_IDLE_RELEASE_DAYS']) delete process.env[k];
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  // 730000 µ$ per IP-month = 1000 µ$ per hour, so every amount reads in hours.
  await setConfig(K.ISP_IP_PRICE, 730_000, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  if (!pg) return;
  await pg`DELETE FROM isp_claims WHERE ip_id IN (SELECT id FROM isp_pool_ips WHERE zone IN ${pg([ZONE, SYNC_ZONE])})`;
  await pg`DELETE FROM isp_pool_ips WHERE zone IN ${pg([ZONE, SYNC_ZONE])}`;
  await pg`DELETE FROM browser_profiles WHERE id IN ${pg(profiles.length ? profiles : ['-'])}`;
  for (const o of orgs) {
    await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

dbTest('every browser from one profile leaves from the same IP, sequential or at once', async () => {
  const org = await newOrg();
  const profile = await newProfile(org);
  await seed('is', 5);
  const first = await claimIspIp({ orgId: org, country: 'IS', profileId: profile, browserId: brw(1) });
  expect(first.fresh).toBe(true);
  const ips = new Set<string>([first.ip]);
  for (let i = 2; i <= 20; i++) {
    const h = await claimIspIp({ orgId: org, country: 'is', profileId: profile, browserId: brw(i) });
    expect(h.fresh).toBe(false);
    ips.add(h.ip);
  }
  // Ten creates of the same profile at once: still that one IP, still one claim.
  const together = await Promise.all(Array.from({ length: 10 }, (_, i) => claimIspIp({ orgId: org, country: 'is', profileId: profile, browserId: brw(100 + i) })));
  for (const h of together) ips.add(h.ip);
  expect([...ips]).toEqual([first.ip]);
  expect((await pg!`SELECT count(*)::int AS n FROM isp_claims WHERE profile_id = ${profile}`)[0].n).toBe(1);
  // The profile read shows it, upper-case country.
  expect(await profileIspView(org, profile)).toMatchObject({ ip: first.ip, country: 'IS' });
  // Another country on the same profile is refused, not a second IP.
  await seed('mt', 1);
  expect(await refusal(claimIspIp({ orgId: org, country: 'mt', profileId: profile, browserId: brw(30) }))).toEqual({ status: 409, code: 'isp_country_mismatch' });
  console.log(`[metric] ip_stability: 30 claims from one profile (20 sequential, 10 concurrent) -> ${ips.size} distinct IP`);
}, 60_000);

dbTest('an IP one org holds is never handed to another org (matrix)', async () => {
  const pool = await seed('lu', 6);
  const matrix = await Promise.all([1, 2, 3, 4].map(() => newOrg()));
  const held = new Map<string, string>(); // ip -> org
  let refusedFull = 0;
  // Each org: two profiles and one browser without a profile, all at once: 12 asks for 6 IPs.
  const asks = (await Promise.all(matrix.flatMap((org, oi) => [
    newProfile(org).then((p) => ({ org, profileId: p as string | null, browserId: brw(200 + oi * 3) })),
    newProfile(org).then((p) => ({ org, profileId: p as string | null, browserId: brw(201 + oi * 3) })),
    Promise.resolve({ org, profileId: null as string | null, browserId: brw(202 + oi * 3) }),
  ])));
  const results = await Promise.allSettled(asks.map((a) => claimIspIp({ orgId: a.org, country: 'lu', profileId: a.profileId, browserId: a.browserId })));
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const prior = held.get(r.value.ip);
      expect(prior === undefined || prior === r.value.orgId).toBe(true);
      held.set(r.value.ip, r.value.orgId);
    } else {
      expect(r.reason).toBeInstanceOf(IspRefusal);
      expect((r.reason as IspRefusal).code).toBe('isp_pool_exhausted');
      refusedFull++;
    }
  }
  expect(held.size).toBe(6);
  expect(refusedFull).toBe(6);
  // The database agrees: no pool IP of this run has two open claims.
  let crossOrg = 0;
  for (const ip of pool) if ((await openClaimsOn(ip)).length > 1) crossOrg++;
  expect(crossOrg).toBe(0);
  console.log(`[metric] cross_org_reuse: 4 orgs x 3 holders racing for 6 IPs -> ${held.size} held, ${refusedFull} refused 503, ${crossOrg} IPs with two orgs`);
}, 60_000);

dbTest('a released IP rests against other orgs for the cooldown, but its last org may take it back at once', async () => {
  const [ip] = await seed('cy', 1);
  const a = await newOrg(), b = await newOrg();
  const pa = await newProfile(a), pb = await newProfile(b);
  const held = await claimIspIp({ orgId: a, country: 'cy', profileId: pa, browserId: brw(300) });
  expect(held.ip).toBe(ip);
  expect(await refusal(claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(301) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  expect(await releaseProfileIsp(a, pa, 'owner')).toEqual({ ip, country: 'cy' });
  // Released, resting: org B is still refused.
  expect(await refusal(claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(302) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  // Org A takes the same IP back at once.
  const again = await claimIspIp({ orgId: a, country: 'cy', profileId: pa, browserId: brw(303) });
  expect(again.ip).toBe(ip);
  expect(again.claimId).not.toBe(held.claimId);
  await releaseIspClaim(again.claimId, 'owner');
  // 13 days on, still resting; 14 days on (the default cooldown), org B may claim it.
  await pg!`UPDATE isp_pool_ips SET released_at = now() - interval '13 days' WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(await refusal(claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(304) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  await pg!`UPDATE isp_pool_ips SET released_at = now() - interval '14 days 1 minute' WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect((await claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(305) })).ip).toBe(ip);
}, 60_000);

dbTest('an empty pool, or a country the pool does not have, is a 503 isp_pool_exhausted', async () => {
  const org = await newOrg();
  expect(await refusal(claimIspIp({ orgId: org, country: 'ad', browserId: brw(400) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  expect((await pg!`SELECT count(*)::int AS n FROM isp_claims WHERE org_id = ${org}`)[0].n).toBe(0);
  // A retired IP is not claimable either.
  const [ip] = await seed('ad', 1);
  await pg!`UPDATE isp_pool_ips SET state = 'retired' WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(await refusal(claimIspIp({ orgId: org, country: 'ad', browserId: brw(401) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
}, 60_000);

dbTest('racing claims: the open-claim unique index lets one IP have one claim', async () => {
  const [ip] = await seed('li', 1);
  const racers = await Promise.all(Array.from({ length: 8 }, () => newOrg()));
  const results = await Promise.allSettled(racers.map((org, i) => claimIspIp({ orgId: org, country: 'li', browserId: brw(500 + i) })));
  const won = results.filter((r) => r.status === 'fulfilled');
  expect(won.length).toBe(1);
  expect(results.filter((r) => r.status === 'rejected' && (r.reason as IspRefusal).code === 'isp_pool_exhausted').length).toBe(7);
  expect((await openClaimsOn(ip)).length).toBe(1);
  // The index itself, without the claim's row lock: a second open claim on the IP is refused by Postgres.
  const [{ id: ipId }] = await pg!`SELECT id FROM isp_pool_ips WHERE ip = ${ip} AND zone = ${ZONE}`;
  const err = await pg!`INSERT INTO isp_claims (id, ip_id, org_id, browser_id, billed_through)
                        VALUES (${'ispc_01KZ0000000000000000000RACE'}, ${ipId}, ${racers[1]}, ${brw(599)}, now())`.catch((e) => e);
  expect(err?.code).toBe('23505');
  expect(err?.constraint_name).toBe('isp_claims_open_ip_uniq');
}, 60_000);

dbTest('the idle sweep releases claims unused for ISP_IDLE_RELEASE_DAYS, and claims whose profile is gone', async () => {
  await seed('mc', 3);
  const org = await newOrg();
  const [used, idle, orphan] = [await newProfile(org), await newProfile(org), await newProfile(org)];
  const u = await claimIspIp({ orgId: org, country: 'mc', profileId: used, browserId: brw(600) });
  const i = await claimIspIp({ orgId: org, country: 'mc', profileId: idle, browserId: brw(601) });
  const o = await claimIspIp({ orgId: org, country: 'mc', profileId: orphan, browserId: brw(602) });
  await pg!`UPDATE isp_claims SET last_used_at = now() - interval '29 days' WHERE id = ${u.claimId}`;
  await pg!`UPDATE isp_claims SET last_used_at = now() - interval '31 days' WHERE id = ${i.claimId}`;
  await pg!`DELETE FROM browser_profiles WHERE id = ${orphan}`;
  const swept = await releaseIdleIspClaims();
  expect(swept.idle).toBeGreaterThanOrEqual(1);
  expect(swept.orphaned).toBeGreaterThanOrEqual(1);
  const state = Object.fromEntries((await pg!`SELECT id, release_reason FROM isp_claims WHERE id IN ${pg!([u.claimId, i.claimId, o.claimId])}`)
    .map((r: any) => [r.id, r.release_reason]));
  expect(state).toEqual({ [u.claimId]: null, [i.claimId]: 'idle', [o.claimId]: 'profile_deleted' });
  // Released IPs are available again, resting from now, with this org as their last.
  const [p] = await pg!`SELECT state, last_org_id, released_at IS NOT NULL AS rested FROM isp_pool_ips WHERE ip = ${i.ip} AND zone = ${ZONE}`;
  expect(p).toMatchObject({ state: 'available', last_org_id: org, rested: true });
}, 60_000);

dbTest('one billing event per claimed hour, exactly once, through the release', async () => {
  await seed('sm', 1);
  const org = await newOrg();
  const profile = await newProfile(org);
  const h = await claimIspIp({ orgId: org, country: 'sm', profileId: profile, browserId: brw(700) });
  // The claim is three hours old: hours h-3, h-2, h-1 and the current one are claimed hours.
  await pg!`UPDATE isp_claims SET claimed_at = now() - interval '3 hours', billed_through = date_trunc('hour', now() - interval '3 hours') WHERE id = ${h.claimId}`;
  const one = await billIspClaims();
  expect(one.failed).toBe(0);
  const events = async (): Promise<any[]> => [...await pg!`SELECT event_type, size_class, quantity::int AS q, unit_price_micros::int AS price, sandbox_id
                                   FROM billing_events WHERE org_id = ${org} ORDER BY ts`];
  expect(await events()).toEqual([{ event_type: 'browser.isp_ip', size_class: 'isp_ip_hours', q: 4, price: 730_000, sandbox_id: null }]);
  expect(chargeMicros(4, 730_000, 'isp_ip_hours')).toBe(4000);
  // Again within the hour: nothing more.
  await billIspClaims();
  expect((await events()).length).toBe(1);
  // The debit reached the ledger once, under the settlement key (billing enforced, dual write).
  const debits = await pg!`SELECT amount_micros::bigint AS m, idempotency_key AS k FROM credit_ledger WHERE org_id = ${org} AND type = 'usage'`;
  expect(debits.map((d: any) => [Number(d.m), String(d.k).startsWith(`isp_ip:${h.claimId}:`)])).toEqual([[-4000, true]]);
  // Released two hours into the future of its cursor: the hours up to its last one, once.
  await pg!`UPDATE isp_claims SET billed_through = billed_through - interval '2 hours' WHERE id = ${h.claimId}`;
  await releaseIspClaim(h.claimId, 'owner');
  await billIspClaims();
  await billIspClaims();
  const after = await events();
  expect(after.length).toBe(2);
  expect(after[1]).toMatchObject({ q: 2 });
  const [{ through, released }] = await pg!`SELECT billed_through AS through, date_trunc('hour', released_at) + interval '1 hour' AS released FROM isp_claims WHERE id = ${h.claimId}`;
  expect(new Date(through).getTime()).toBe(new Date(released).getTime());
  console.log(`[metric] billing: 3h-old claim -> 1 event of 4 IP-hours (${chargeMicros(4, 730_000, 'isp_ip_hours')} µ$); replay -> 0 events; release -> 1 event`);
}, 60_000);

dbTest('the grant is the URL of the claimed IP for its own org only, and none once released', async () => {
  const [ip] = await seed('va', 1);
  const org = await newOrg(), other = await newOrg();
  const h = await claimIspIp({ orgId: org, country: 'va', browserId: brw(800) });
  const meta = { browser_id: brw(800), [ISP_CLAIM_KEY]: h.claimId };
  expect(ispClaimOf({ metadata: meta })).toBe(h.claimId);
  // Not on a sandbox that is no browser's, and not in another shape.
  expect(ispClaimOf({ metadata: { [ISP_CLAIM_KEY]: h.claimId } })).toBeNull();
  expect(ispClaimOf({ metadata: { browser_id: brw(800), [ISP_CLAIM_KEY]: 'ispc_x' } })).toBeNull();
  const grants = await ispGrantUrls([{ id: 'sbx_mine', orgId: org, claimId: h.claimId }, { id: 'sbx_theirs', orgId: other, claimId: h.claimId }]);
  expect([...grants.keys()]).toEqual(['sbx_mine']);
  const u = new URL(grants.get('sbx_mine')!);
  expect(`${u.protocol}//${u.host}`).toBe('http://brd.superproxy.io:44445');
  expect(decodeURIComponent(u.username)).toBe(`brd-customer-hl_fake-zone-${ZONE}-ip-${ip}`);
  expect(decodeURIComponent(u.password)).toBe('isp-pass');
  await releaseIspClaim(h.claimId, 'browser_deleted');
  expect((await ispGrantUrls([{ id: 'sbx_mine', orgId: org, claimId: h.claimId }])).size).toBe(0);
}, 60_000);

dbTest('a create refused before its sandbox gives back a claim it made, never one another create is using', async () => {
  await seed('fo', 2);
  const org = await newOrg();
  const profile = await newProfile(org);
  const made = await claimIspIp({ orgId: org, country: 'fo', profileId: profile, browserId: brw(900) });
  expect(made.fresh).toBe(true);
  // A second create of the profile picked it up meanwhile (it stamps last_used_at): kept.
  await pg!`UPDATE isp_claims SET last_used_at = claimed_at + interval '1 second' WHERE id = ${made.claimId}`;
  expect(await releaseIspClaim(made.claimId, 'create_refused', { onlyIfUnused: true })).toBeNull();
  expect((await openIspClaim(org, { profileId: profile }))?.claimId).toBe(made.claimId);
  // Unused since it was made: given back.
  await pg!`UPDATE isp_claims SET last_used_at = claimed_at WHERE id = ${made.claimId}`;
  expect(await releaseIspClaim(made.claimId, 'create_refused', { onlyIfUnused: true })).toEqual({ ip: made.ip, country: 'fo' });
  expect(await openIspClaim(org, { profileId: profile })).toBeNull();
}, 60_000);

dbTest('a reservation keeps an org\'s IPs from every other org, held or not', async () => {
  const [ip1, ip2] = await seed('gi', 2);
  const r = await newOrg(), x = await newOrg();
  expect(await reserveIspIps([{ orgId: r, country: 'gi', count: 1 }])).toMatchObject({ reserved: 1 });
  const [{ ip: reserved }] = await pg!`SELECT ip FROM isp_pool_ips WHERE zone = ${ZONE} AND country = 'gi' AND reserved_org_id = ${r}`;
  const free = reserved === ip1 ? ip2 : ip1;
  // Org X gets the unreserved one, then nothing.
  expect((await claimIspIp({ orgId: x, country: 'gi', browserId: brw(1000) })).ip).toBe(free);
  expect(await refusal(claimIspIp({ orgId: x, country: 'gi', browserId: brw(1001) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  // Org R gets its reserved one.
  expect((await claimIspIp({ orgId: r, country: 'gi', browserId: brw(1002) })).ip).toBe(reserved);
  // The operator removes the reservation: given back, and the claim stays.
  expect(await reserveIspIps([])).toMatchObject({ unreserved: 1 });
  expect((await openClaimsOn(reserved)).length).toBe(1);
}, 60_000);

dbTest('the provider sync adds new IPs, retires missing ones (releasing their claims), and tops up only when asked', async () => {
  // A zone of its own: the sync owns every row of its zone, and the other tests' rows are not this zone's.
  process.env.BRIGHTDATA_ISP_ZONE = SYNC_ZONE;
  const org = await newOrg();
  const calls: { method: string; url: string; body?: any }[] = [];
  let listed: Array<{ ip: string; maxmind: string }> = [{ ip: '198.19.0.1', maxmind: 'NO' }, { ip: '198.19.0.2', maxmind: 'no' }, { ip: 'bogus', maxmind: 'no' }];
  const fake = (async (url: string, init: any) => {
    calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
    expect(init.headers.authorization).toBe('Bearer tok-fake');
    if (init.method === 'GET') return new Response(JSON.stringify({ ips: listed }), { status: 200 });
    const { count: n, country } = JSON.parse(init.body);
    const fresh = Array.from({ length: n }, (_, i) => `198.19.1.${i + 1}`);
    // Bought IPs are in the zone's list from now on, as at the provider.
    listed = [...listed, ...fresh.map((ip) => ({ ip, maxmind: country }))];
    return new Response(JSON.stringify({ ips: [], new_ips: fresh }), { status: 200 });
  }) as unknown as typeof fetch;
  const [first] = await syncIspPool(fake);
  expect(first).toMatchObject({ provider: 'brightdata', listed: 2, added: 2, retired: 0, bought: 0 });
  expect(calls[0].url).toBe(`https://api.brightdata.com/zone/ips?zone=${SYNC_ZONE}`);
  // Countries come lower-cased from maxmind; the invalid address was dropped.
  expect((await pg!`SELECT ip, country, state FROM isp_pool_ips WHERE zone = ${SYNC_ZONE} AND country = 'no' ORDER BY ip`).map((r: any) => r.ip)).toEqual(['198.19.0.1', '198.19.0.2']);
  const h = await claimIspIp({ orgId: org, country: 'no', browserId: brw(1100) });
  // The zone drops the held IP: retired, and its claim released.
  listed = listed.filter((l) => l.ip !== h.ip);
  const [second] = await syncIspPool(fake);
  expect(second.retired).toBe(1);
  expect((await pg!`SELECT release_reason FROM isp_claims WHERE id = ${h.claimId}`)[0].release_reason).toBe('retired');
  expect((await pg!`SELECT state FROM isp_pool_ips WHERE ip = ${h.ip} AND zone = ${SYNC_ZONE}`)[0].state).toBe('retired');
  // An empty answer retires nothing.
  const saved = listed; listed = [];
  expect((await syncIspPool(fake))[0].retired).toBe(0);
  listed = saved;
  // Top-up off (the default): the exhausted country buys nothing.
  const other = await newOrg();
  await claimIspIp({ orgId: other, country: 'no', browserId: brw(1101) });
  calls.length = 0;
  expect((await syncIspPool(fake))[0].bought).toBe(0);
  expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  // On, with a cap: one batch of ISP_TOPUP_BATCH, capped by ISP_POOL_MAX_PER_COUNTRY.
  process.env.ISP_AUTO_TOPUP = '1'; process.env.ISP_TOPUP_BATCH = '5'; process.env.ISP_POOL_MAX_PER_COUNTRY = '4';
  try {
    const [topped] = await syncIspPool(fake);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.body)).toEqual([{ customer: 'hl_fake', zone: SYNC_ZONE, count: 3, country: 'no' }]);
    expect(topped.bought).toBe(3);
    // Full at the cap with nothing free: no more buying.
    for (let i = 0; i < 3; i++) await claimIspIp({ orgId: other, country: 'no', profileId: await newProfile(other), browserId: brw(1102 + i) });
    calls.length = 0;
    await syncIspPool(fake);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  } finally {
    delete process.env.ISP_AUTO_TOPUP; delete process.env.ISP_TOPUP_BATCH; delete process.env.ISP_POOL_MAX_PER_COUNTRY;
    process.env.BRIGHTDATA_ISP_ZONE = ZONE;
  }
}, 60_000);
