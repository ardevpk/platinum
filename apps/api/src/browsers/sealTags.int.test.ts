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
import { resetSealTagCursors, sealTagCursors, sealedTagPass, sweepSealedBrowsers, tagRecentlySealed, tagSealedBrowsers } from './sealTags';
import { startedFromSealedProfile } from './service';
import { refuseSaveFromSealed, updateProfile } from './profiles';

const pg = intPg(2);
let orgA = '', orgB = '', templateId = '';

const profile = async (orgId: string, exportable: boolean) => {
  const id = `bpf_${ulid()}`;
  await pg`INSERT INTO browser_profiles (id, org_id, name, exportable) VALUES (${id}, ${orgId}, ${id}, ${exportable})`;
  return id;
};
/** A browser and its sandbox, the sandbox's metadata as its create left it. */
const browser = async (orgId: string, meta: Record<string, unknown>, o: { deleted?: boolean; browserDeleted?: boolean } = {}) => {
  const bid = `brw_${ulid()}`;
  const sid = await makeSandbox(pg, { orgId, templateId }, { state: o.deleted ? 'deleted' : 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: bid, team: 'kept', ...meta })},
                                deleted_at = ${o.deleted ? new Date() : null} WHERE id = ${sid}`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, deleted_at, created_at, updated_at)
           VALUES (${bid}, ${orgId}, ${sid}, now(), ${o.browserDeleted ? new Date() : null}, now(), now())`;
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
  // Stopped: an untagged sandbox's routes then answer their own 409 without queueing guest work.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${b.sid}`;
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
  // At once, inside the route's one-second row cache that still holds the untagged row: the tagging
  // drops it (noteSandboxSealed), and the expose check never kept the absent tag.
  expect(await call('/exec', { cmd: ['true'] })).toEqual({ status: 403, code: 'profile_sealed' });
  expect(await call('/expose', { port: 8080 })).toEqual({ status: 403, code: 'profile_sealed' });
}, 60_000);

dbTest('the copies a newly sealed sandbox left before the tag are reported, never deleted', async () => {
  const pid = await profile(orgA, false);
  const b = await browser(orgA, { browser_profile_id: pid });
  const clean = await browser(orgA, { browser_profile_id: pid });
  // A snapshot, a fork and a backup, all made while it was not sealed.
  await pg`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes)
           VALUES (${`snap_${ulid()}`}, ${b.sid}, 'm', 'unsigned-v1', 1, 1)`;
  const fork = await makeSandbox(pg, { orgId: orgA, templateId }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ forkedFrom: b.sid })} WHERE id = ${fork}`;
  await pg`UPDATE sandboxes SET backup_s3_key = 'local/backups/x.tar' WHERE id = ${b.sid}`;

  const r = await tagSealedBrowsers({ profileIds: [pid] });
  expect(r.tagged.sort()).toEqual([b.sid, clean.sid].sort());
  expect(r.copies).toEqual([{ sandboxId: b.sid, snapshots: 1, children: [fork], backup: true }]);
  // Reported only: the fork, the snapshot and the backup are all still there.
  expect((await pg`SELECT deleted_at FROM sandboxes WHERE id = ${fork}`)[0].deleted_at).toBeNull();
  expect((await pg`SELECT count(*)::int AS n FROM snapshots WHERE sandbox_id = ${b.sid}`)[0].n).toBe(1);
  expect((await pg`SELECT backup_s3_key FROM sandboxes WHERE id = ${b.sid}`)[0].backup_s3_key).toBe('local/backups/x.tar');
  await pg`DELETE FROM snapshots WHERE sandbox_id = ${b.sid}`;
}, 60_000);

dbTest('the save refusal is one helper, and every save* function in profiles.ts calls it before it reads the browser', async () => {
  const sealed = await profile(orgA, false);
  const b = await browser(orgA, { browser_profile_id: sealed, browser_profile_sealed: true });
  const auth = { orgId: orgA, role: 'org', apiKeyId: null } as any;
  // As saveProfile and a full-profile save (#3923's saveFullProfile) call it: exportable target refused.
  let err: any = null;
  try { await refuseSaveFromSealed(auth, b.bid, { exportable: true }); } catch (e) { err = e; }
  expect([err?.status, err?.code]).toEqual([403, 'profile_sealed']);
  await refuseSaveFromSealed(auth, b.bid, { exportable: false });
  // Any merge order with a new save path stays safe: each save* function calls the helper before
  // it reads the browser or the guest.
  const src = readFileSync(new URL('./profiles.ts', import.meta.url), 'utf8');
  const saves = [...src.matchAll(/async function (save\w*)\(/g)];
  expect(saves.length).toBeGreaterThanOrEqual(1);
  for (const m of saves) {
    const body = src.slice(m.index!, src.indexOf('\n}\n', m.index!));
    const helper = body.indexOf('refuseSaveFromSealed(');
    const firstRead = Math.min(...['getBrowser(', 'execInvm(', 'captureCmd', 'archiveCaptureCmd'].map((k) => body.indexOf(k)).filter((i) => i >= 0));
    expect([m[1], helper >= 0 && helper < firstRead]).toEqual([m[1], true]);
  }
}, 60_000);

// The leader's pass is driven by sealed profiles, so how many other browser sandboxes the region
// runs does not matter: a seal served elsewhere (here, a direct UPDATE: no seal-time tagging ran)
// reaches a browser that sorts after more candidates than one pass of the sandbox walk reads.
dbTest('the leader\'s pass tags a late seal behind more than a pass of other candidates, within two passes', async () => {
  resetSealTagCursors();
  // Ten live, untagged browsers of exportable profiles: candidates of any sandbox walk, never tagged.
  for (let i = 0; i < 10; i++) await browser(orgB, { browser_profile_id: await profile(orgB, true) });
  const lateProfile = await profile(orgA, true);
  const late = await browser(orgA, { browser_profile_id: lateProfile });
  // Sealed by another region's control plane: only the global row changes.
  await pg`UPDATE browser_profiles SET exportable = false, updated_at = now() WHERE id = ${lateProfile}`;
  const bounds = { pageSize: 2, maxPages: 2, profilePage: 50, profilePages: 4 };
  let passes = 0;
  while ((await meta(late.sid)).browser_profile_sealed !== true && passes < 2) { await sealedTagPass(bounds); passes++; }
  expect((await meta(late.sid)).browser_profile_sealed).toBe(true);
  expect(passes).toBeLessThanOrEqual(2);
  // Caught up, a later seal is read from the watermark on (its trailing window), not from the start.
  const later = await profile(orgA, true);
  const laterB = await browser(orgA, { browser_profile_id: later });
  await pg`UPDATE browser_profiles SET exportable = false, updated_at = now() WHERE id = ${later}`;
  expect((await tagRecentlySealed(bounds)).tagged).toEqual([laterB.sid]);
}, 60_000);

dbTest('the full sweep keeps its cursor across passes and gets through every candidate in the end', async () => {
  resetSealTagCursors();
  // Sealed long ago, behind any watermark: only the sweep can find their browsers.
  const old = await profile(orgB, true);
  await pg`UPDATE browser_profiles SET exportable = false, updated_at = now() - interval '30 days' WHERE id = ${old}`;
  await tagRecentlySealed({ profilePage: 1000 });
  const behind = [];
  for (let i = 0; i < 3; i++) behind.push((await browser(orgB, { browser_profile_id: old })).sid);
  const candidates = (await pg`SELECT count(*)::int AS n FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
    WHERE b.deleted_at IS NULL AND s.deleted_at IS NULL AND s.metadata ->> 'browser_profile_id' IS NOT NULL
      AND coalesce(s.metadata ->> 'browser_profile_sealed', '') <> 'true'`)[0].n as number;
  expect(candidates).toBeGreaterThan(4);
  // Two candidates a call: the three, which sort last, are reached only if the cursor is kept.
  let calls = 0;
  for (;;) {
    const r = await sweepSealedBrowsers({ pageSize: 2, maxPages: 1 });
    calls++;
    if (r.done || calls > candidates) break;
  }
  for (const s of behind) expect((await meta(s)).browser_profile_sealed).toBe(true);
  expect(calls).toBeLessThanOrEqual(Math.ceil(candidates / 2) + 1);
}, 60_000);

dbTest('a deleted browser\'s row is never read: its sandbox is gone or going', async () => {
  const pid = await profile(orgA, false);
  const b = await browser(orgA, { browser_profile_id: pid }, { browserDeleted: true });
  expect((await tagSealedBrowsers({ profileIds: [pid] })).tagged).toEqual([]);
  expect((await meta(b.sid)).browser_profile_sealed).toBeUndefined();
}, 60_000);

dbTest('the seal\'s answer says how many running browsers it sealed in this region', async () => {
  const { Hono } = await import('hono');
  const { browserProfilesRoute } = await import('../api/browserProfiles');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: orgA, role: 'org', apiKeyId: null }); await next(); });
  app.route('/v1/browsers', browserProfilesRoute);
  const patch = (pid: string, body: unknown) => app.request(`/v1/browsers/profiles/${pid}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const pid = await profile(orgA, true);
  await browser(orgA, { browser_profile_id: pid });
  await browser(orgA, { browser_profile_id: pid });
  const sealed = await patch(pid, { exportable: false });
  expect(sealed.status).toBe(200);
  expect(sealed.headers.get('x-pt-browsers-sealed')).toBe('2');
  // Not a seal (already sealed, or only metadata): no such header.
  expect((await patch(pid, { exportable: false })).headers.get('x-pt-browsers-sealed')).toBeNull();
  expect((await patch(pid, { metadata: { owner: 'u1' } })).headers.get('x-pt-browsers-sealed')).toBeNull();
}, 60_000);

// A new leader reads new seals first: a seal made just after a deploy is not queued behind every
// profile sealed before it. The backlog still gets walked, with what is left of each pass.
dbTest('a seal made right after a leader starts is tagged in its first pass, behind a backlog of 300 sealed profiles', async () => {
  resetSealTagCursors();
  const tag = ulid().slice(-8).toLowerCase();
  await pg`INSERT INTO browser_profiles (id, org_id, name, exportable, updated_at)
           SELECT ${`bpf_bl${tag}`} || lpad(g::text, 4, '0'), ${orgB}, ${`backlog-${tag}-`} || g, false,
                  now() - interval '30 days' - make_interval(secs => g)
             FROM generate_series(1, 300) g`;
  // The backlog's newest profile has a browser: it is the backlog's last row.
  const backlogBrowser = await browser(orgB, { browser_profile_id: `bpf_bl${tag}0001` });
  const fresh = await profile(orgA, true);
  const freshBrowser = await browser(orgA, { browser_profile_id: fresh });
  await pg`UPDATE browser_profiles SET exportable = false, updated_at = now() WHERE id = ${fresh}`;

  // 250 profiles a pass, at most 100 of them the head's: an oldest-first walk would read only backlog.
  const bounds = { profilePage: 50, profilePages: 5, headPages: 2, pageSize: 50, maxPages: 2 };
  await tagRecentlySealed(bounds);
  expect((await meta(freshBrowser.sid)).browser_profile_sealed).toBe(true);
  expect((await meta(backlogBrowser.sid)).browser_profile_sealed).toBeUndefined();
  let passes = 1;
  while (sealTagCursors().backlog !== null && passes < 10) { await tagRecentlySealed(bounds); passes++; }
  expect(sealTagCursors().backlog).toBeNull();
  expect((await meta(backlogBrowser.sid)).browser_profile_sealed).toBe(true);
  expect(passes).toBeLessThanOrEqual(4);
}, 60_000);

dbTest('passes that find nothing new leave the head where it rests: it never drifts back', async () => {
  // Nothing sealed in the last day (this file's own rows; each file runs on its own database), so
  // every pass's head window is empty.
  await pg`UPDATE browser_profiles SET updated_at = updated_at - interval '1 day' WHERE exportable = false`;
  resetSealTagCursors();
  await tagRecentlySealed({ profilePage: 1000 });
  const rest = sealTagCursors().head!.from.at;
  for (let i = 0; i < 3; i++) await tagRecentlySealed({ profilePage: 1000 });
  expect(sealTagCursors().head!.from.at).toBe(rest);
}, 60_000);

dbTest('wiring: every region leader runs the pass from server.ts', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  expect(src).toContain('startSealedBrowserTagger(() => regionLeader.isLeader());');
});
