// browser_profile_sealed for browsers that started before their profile was sealed, against real
// Postgres (sealTags.ts). The pass tags a live browser's sandbox whose profile is now sealed, in the
// same organization, and nothing else; a second pass is a no-op; pages are bounded and resume.
// Sealing a profile (updateProfile) tags this region's browsers started from it at once.
//
// Run: DATABASE_URL=... bun test src/browsers/sealTags.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { tagSealedBrowsers } from './sealTags';
import { startedFromSealedProfile } from './service';
import { updateProfile } from './profiles';

const pg = intPg(2);
let orgA = '', orgB = '', templateId = '';

const profile = async (orgId: string, exportable: boolean) => {
  const id = `bpf_${ulid()}`;
  await pg`INSERT INTO browser_profiles (id, org_id, name, exportable) VALUES (${id}, ${orgId}, ${id}, ${exportable})`;
  return id;
};
/** A browser and its sandbox, the sandbox's metadata as its create left it. */
const browser = async (orgId: string, meta: Record<string, unknown>, o: { deleted?: boolean } = {}) => {
  const bid = `brw_${ulid()}`;
  const sid = await makeSandbox(pg, { orgId, templateId }, { state: o.deleted ? 'deleted' : 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: bid, team: 'kept', ...meta })},
                                deleted_at = ${o.deleted ? new Date() : null} WHERE id = ${sid}`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, created_at, updated_at)
           VALUES (${bid}, ${orgId}, ${sid}, now(), now(), now())`;
  return { bid, sid };
};
const meta = async (sid: string) => (await pg`SELECT metadata FROM sandboxes WHERE id = ${sid}`)[0].metadata as Record<string, unknown>;
const ours = (ids: string[], mine: string[]) => ids.filter((i) => mine.includes(i)).sort();

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
});
afterAll(async () => {
  if (DB_READY) {
    for (const org of [orgA, orgB]) {
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
  }
  await pg.end();
});

dbTest('a pass tags exactly the live browsers whose profile is sealed in their own org, and a second pass is a no-op', async () => {
  const sealedA = await profile(orgA, false);
  const openA = await profile(orgA, true);
  const sealedB = await profile(orgB, false);
  const want = await browser(orgA, { browser_profile_id: sealedA });
  const open = await browser(orgA, { browser_profile_id: openA });
  const already = await browser(orgA, { browser_profile_id: sealedA, browser_profile_sealed: true });
  const gone = await browser(orgA, { browser_profile_id: sealedA }, { deleted: true });
  // Another org's sandbox naming org A's sealed profile: never org A's profile to seal it with.
  const foreign = await browser(orgB, { browser_profile_id: sealedA });
  const noProfile = await browser(orgA, {});
  const otherOrgOwn = await browser(orgB, { browser_profile_id: sealedB });
  const mine = [want, open, already, gone, foreign, noProfile, otherOrgOwn].map((b) => b.sid);
  const before = Object.fromEntries(await Promise.all(mine.map(async (s) => [s, await meta(s)])));

  const first = await tagSealedBrowsers();
  expect(first.done).toBe(true);
  expect(ours(first.tagged, mine)).toEqual([want.sid, otherOrgOwn.sid].sort());
  // Merged in, as the create writes it: the rest of the metadata kept.
  expect(await meta(want.sid)).toEqual({ ...before[want.sid], browser_profile_sealed: true });
  for (const b of [open, gone, foreign, noProfile]) expect(await meta(b.sid)).toEqual(before[b.sid]);
  expect(await meta(already.sid)).toEqual(before[already.sid]);
  // What the tag turns on: save-profile's refusal reads it.
  expect(await startedFromSealedProfile({ orgId: orgA, role: 'org' } as any, want.bid)).toBe(true);
  expect(await startedFromSealedProfile({ orgId: orgA, role: 'org' } as any, open.bid)).toBe(false);

  const second = await tagSealedBrowsers();
  expect(ours(second.tagged, mine)).toEqual([]);
  for (const s of mine) expect((await meta(s)).browser_profile_sealed).toBe(s === want.sid || s === otherOrgOwn.sid || s === already.sid ? true : undefined);
}, 60_000);

dbTest('a pass is bounded by its pages and the next one goes on; profileIds narrows it', async () => {
  const sealed = await profile(orgA, false);
  const elsewhere = await profile(orgA, false);
  const many = [];
  for (let i = 0; i < 3; i++) many.push((await browser(orgA, { browser_profile_id: sealed })).sid);
  const other = (await browser(orgA, { browser_profile_id: elsewhere })).sid;

  // Narrowed to one profile, one sandbox a page, one page a pass.
  const seen: string[] = [];
  let passes = 0;
  for (;;) {
    const r = await tagSealedBrowsers({ profileIds: [sealed], pageSize: 1, maxPages: 1 });
    seen.push(...r.tagged);
    passes++;
    if (r.done) break;
    expect(passes).toBeLessThan(10);
  }
  expect(seen.sort()).toEqual([...many].sort());
  expect(passes).toBeGreaterThanOrEqual(3);
  expect((await meta(other)).browser_profile_sealed).toBeUndefined();
  expect((await tagSealedBrowsers({ profileIds: [] })).tagged).toEqual([]);
  expect((await tagSealedBrowsers({ profileIds: [elsewhere] })).tagged).toEqual([other]);
}, 60_000);

dbTest('sealing a profile tags the browsers already running from it, at once; an exportable one keeps them untagged', async () => {
  const pid = await profile(orgA, true);
  const keep = await profile(orgA, true);
  const running = await browser(orgA, { browser_profile_id: pid });
  const bystander = await browser(orgA, { browser_profile_id: keep });
  const auth = { orgId: orgA, role: 'org', apiKeyId: null } as any;

  // A metadata change on an exportable profile tags nothing.
  await updateProfile(auth, pid, { metadata: { owner: 'u1' } });
  expect((await meta(running.sid)).browser_profile_sealed).toBeUndefined();

  const v = await updateProfile(auth, pid, { exportable: false });
  expect(v.exportable).toBe(false);
  expect((await meta(running.sid)).browser_profile_sealed).toBe(true);
  expect(await startedFromSealedProfile(auth, running.bid)).toBe(true);
  expect((await meta(bystander.sid)).browser_profile_sealed).toBeUndefined();
  // Sealing again is a no-op.
  await updateProfile(auth, pid, { exportable: false });
  expect(await meta(running.sid)).toMatchObject({ browser_profile_sealed: true, team: 'kept' });
}, 60_000);

dbTest('once tagged, the sandbox seal applies to it at once in this process: exec and a foreign expose answer 403', async () => {
  const { Hono } = await import('hono');
  const { sandboxesRoute } = await import('../api/sandboxes');
  const pid = await profile(orgA, true);
  const b = await browser(orgA, { browser_profile_id: pid });
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: orgA, role: 'org', apiKeyId: 'key_tag', scopes: ['*'] }); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  const call = async (path: string, body: unknown) => {
    const res = await app.request(`/v1/sandboxes/${b.sid}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, code: ((await res.json().catch(() => ({}))) as any).code };
  };
  // Untagged: neither is the seal's answer (the expose read is now remembered as unsealed).
  for (const [path, body] of [['/expose', { port: 8080 }], ['/exec', { cmd: ['true'] }]] as const) {
    expect((await call(path, body)).code).not.toBe('profile_sealed');
  }
  await updateProfile({ orgId: orgA, role: 'org', apiKeyId: null } as any, pid, { exportable: false });
  // Past the route's one-second row cache; the expose answer is told at once (noteSandboxSealed).
  await Bun.sleep(1100);
  expect(await call('/expose', { port: 8080 })).toEqual({ status: 403, code: 'profile_sealed' });
  expect(await call('/exec', { cmd: ['true'] })).toEqual({ status: 403, code: 'profile_sealed' });
}, 60_000);

dbTest('wiring: every region leader runs the pass from server.ts', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  expect(src).toContain('startSealedBrowserTagger(() => regionLeader.isLeader());');
});
