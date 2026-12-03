// browser_profile_sealed is reserved sandbox metadata, against the real sandboxes route and real
// rows. The browsers service puts it on a browser's sandbox when the browser starts from a sealed
// profile (browsers/service.ts initialize, on the in-process dispatcher's service channel), and
// save-profile reads it to keep that browser's state out of every exportable profile
// (browsers/profiles.ts saveProfile). A caller who could strip it would launder a sealed profile;
// so no caller can set it or strip it, on a create or on an update.
//
// Run:
//   DATABASE_URL=... bun test src/api/sandboxes.browserSealedTag.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { internalRequest } from '../compat/core/dispatch';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const BRW = (n: number) => `brw_01KZ00000000000000000000${String(n).padStart(2, '0')}`;
const PROFILE = 'bpf_01KZ0000000000000000000SXD';

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_sealed_tag', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const body = (metadata?: Record<string, unknown>) => ({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...(metadata ? { metadata } : {}) });
const req = async (method: string, path: string, json?: unknown) => {
  const res = await app.request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};
/** A caller's create, over HTTP. */
const callerCreate = async (metadata: Record<string, unknown>) => {
  const r = await req('POST', '/v1/sandboxes', body(metadata));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
};
/** The browsers service's create, tagged on the service channel. */
const serviceCreate = async (service: Record<string, unknown>, metadata?: Record<string, unknown>) => {
  const r = await internalRequest<any>(auth(), 'POST', '/', body(metadata), undefined, service as any);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
};
const metadataOf = async (sandboxId: string) =>
  ((await pg!`SELECT metadata FROM sandboxes WHERE id = ${sandboxId}`)[0]?.metadata ?? {}) as Record<string, unknown>;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('a caller\'s POST /v1/sandboxes cannot set browser_profile_sealed, in any shape', async () => {
  for (const forged of [true, 'true', false]) {
    const id = await callerCreate({ browser_id: BRW(1), browser_profile_id: PROFILE, browser_profile_sealed: forged, team: 'growth' });
    const meta = await metadataOf(id);
    expect(meta.team).toBe('growth');
    expect(meta.browser_profile_sealed).toBeUndefined();
    expect(meta.browser_id).toBeUndefined();
  }
}, 60_000);

dbTest('the browsers service\'s seal is stored, and only as it sends it; a caller\'s metadata beside it cannot undo it', async () => {
  const sealed = await serviceCreate({ browser_id: BRW(2), browser_profile_id: PROFILE, browser_profile_sealed: true }, { browser_profile_sealed: false, team: 'growth' });
  expect(await metadataOf(sealed)).toMatchObject({ browser_id: BRW(2), browser_profile_id: PROFILE, browser_profile_sealed: true, team: 'growth' });

  // A seal not in the service's shape, or without its browser, is not carried.
  const loose = await serviceCreate({ browser_id: BRW(3), browser_profile_id: PROFILE, browser_profile_sealed: 'true' });
  expect((await metadataOf(loose)).browser_profile_sealed).toBeUndefined();
  const orphan = await internalRequest<any>(auth(), 'POST', '/', body(), undefined, { browser_profile_sealed: true } as any);
  expect(orphan.status).toBe(201);
  expect((await metadataOf(orphan.body.id)).browser_profile_sealed).toBeUndefined();
  // A profile id that fails its shape never costs the browser its seal.
  const badProfile = await serviceCreate({ browser_id: BRW(4), browser_profile_id: 'bpf_x', browser_profile_sealed: true });
  expect(await metadataOf(badProfile)).toMatchObject({ browser_id: BRW(4), browser_profile_sealed: true });
  expect((await metadataOf(badProfile)).browser_profile_id).toBeUndefined();
}, 60_000);

dbTest('a caller\'s PATCH /v1/sandboxes/:id cannot strip or set browser_profile_sealed', async () => {
  const sealed = await serviceCreate({ browser_id: BRW(5), browser_profile_id: PROFILE, browser_profile_sealed: true });
  const plain = await callerCreate({ team: 'growth' });
  for (const [id, want] of [[sealed, true], [plain, undefined]] as const) {
    for (const patch of [
      { name: `renamed-${id.slice(-6).toLowerCase()}`, metadata: { browser_profile_sealed: false } },
      { auto_resume: false, metadata: {} },
      { name: null, metadata: { browser_profile_sealed: true, browser_id: BRW(6) } },
    ]) {
      const r = await req('PATCH', `/v1/sandboxes/${id}`, patch);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect((await metadataOf(id)).browser_profile_sealed).toBe(want);
    }
  }
}, 60_000);
