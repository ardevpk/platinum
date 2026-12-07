// POST/GET /v1/volumes/{v}/convert: an org moves its own block drive onto a
// shared volume (vol/convertVolume.ts over vol/driveToShared.ts). Every
// refusal answers its own code and starts nothing; a dry run checks and
// starts nothing; a run's state lives in volume_convert_runs, so another
// process reads it and a run whose process died reads as interrupted; another
// org sees none of it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeHost, makeOrg, cleanupOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { volumesRoute } = await import('./volumes');
const { __setSharedfsFilesForTests } = await import('../vol/sharedfsFiles');
const { newVolumeId } = await import('../vol/paths');
const { url: dbUrl } = await import('../db/client');

const pg = intPg();
const GIB = 1024 ** 3;
let org = '';
let other = '';
let host = '';

function appFor(orgId: () => string) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: orgId(), apiKeyId: 'key_convert', userId: null, scopes: null }); await next(); });
  app.route('/v1/volumes', volumesRoute);
  return app;
}
const mine = appFor(() => org);
const theirs = appFor(() => other);
const convert = (v: string, body: unknown, app = mine) => app.request(`/v1/volumes/${v}/convert`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const state = async (v: string, app = mine) => { const r = await app.request(`/v1/volumes/${v}/convert`); return { status: r.status, body: await r.json() as any }; };

async function volume(o: { syncMode?: string; fsType?: string; temporary?: boolean; retention?: unknown; mountPath?: string; head?: string | null } = {}): Promise<{ id: string; name: string }> {
  const id = newVolumeId();
  const name = `cv-${id.slice(-10).toLowerCase()}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format,
                                sync_mode, fs_type, temporary, retention, mount_path, head_commit_id)
           VALUES (${id}, ${org}, ${name}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'d'.repeat(64)}, 2,
                   ${o.syncMode ?? 'drive'}, ${o.fsType ?? 'block'}, ${o.temporary ?? false},
                   ${o.retention === undefined ? null : pg.json(o.retention as any)}, ${o.mountPath ?? null},
                   ${o.head === undefined ? `vc_${id.slice(4)}` : o.head})`;
  return { id, name };
}

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  other = await makeOrg(pg);
});
afterAll(async () => {
  __setSharedfsFilesForTests(null);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volumes WHERE org_id IN ${pg([org, other])}`;
  if (host) await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  await cleanupOrg(pg, other);
  await pg.end();
});

async function serveShared() {
  if (host) return;
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 2), last_heartbeat = now() WHERE id = ${host}`;
  // A file API address nothing answers on: the checks pass, the copy cannot.
  __setSharedfsFilesForTests({ url: 'http://127.0.0.1:9', token: 'test-token' });
}

const runs = async (id: string) => (await pg`SELECT count(*)::int AS n FROM volume_convert_runs WHERE volume_id = ${id}`)[0]!.n as number;

dbTest('shared volumes not served here: 503 sharedfs_unavailable, nothing started', async () => {
  __setSharedfsFilesForTests(null);
  const v = await volume();
  const r = await convert(v.name, { to: 'shared' });
  const b = await r.json() as any;
  expect(r.status, JSON.stringify(b)).toBe(503);
  expect(b.code).toBe('sharedfs_unavailable');
  expect(await runs(v.id)).toBe(0);
});

dbTest('the body: to must be "shared"; "block" says it is not offered', async () => {
  await serveShared();
  const v = await volume();
  const none = await convert(v.name, {});
  expect(none.status).toBe(400);
  const back = await convert(v.name, { to: 'block' });
  expect(back.status).toBe(400);
  expect((await back.json() as any).error).toContain('cannot be moved back to block');
  expect(await runs(v.id)).toBe(0);
});

dbTest('each refusal answers its own code and starts nothing', async () => {
  await serveShared();
  const cases: Array<[Parameters<typeof volume>[0], number, string]> = [
    [{ syncMode: 'git' }, 409, 'not_drive_mode'],
    [{ temporary: true }, 409, 'temporary_volume'],
    [{ retention: { mode: 'never_expire' } }, 409, 'own_retention'],
    [{ fsType: 'sharedfs' }, 409, 'already_shared'],
    [{ mountPath: '/' }, 409, 'root_disk'],
    [{ head: null }, 503, 'volume_not_ready'],
  ];
  for (const [opts, status, code] of cases) {
    const v = await volume(opts);
    for (const dry_run of [false, true]) {
      const r = await convert(v.id, { to: 'shared', dry_run });
      const b = await r.json() as any;
      expect([r.status, b.code], JSON.stringify({ opts, b })).toEqual([status, code]);
    }
    expect(await runs(v.id)).toBe(0);
    expect((await pg`SELECT fs_type FROM volumes WHERE id = ${v.id}`)[0]!.fs_type).toBe(opts?.fsType ?? 'block');
  }
  // The git refusal says how to switch it.
  const g = await volume({ syncMode: 'git' });
  expect((await (await convert(g.name, { to: 'shared' })).json() as any).error).toContain('"sync_mode": "drive"');
});

dbTest('dry run on an eligible drive: 200 eligible, no run', async () => {
  await serveShared();
  const v = await volume();
  const r = await convert(v.name, { to: 'shared', dry_run: true });
  const b = await r.json() as any;
  expect(r.status, JSON.stringify(b)).toBe(200);
  expect(b).toMatchObject({ dry_run: true, eligible: true, volume_id: v.id, to: 'shared' });
  expect(await runs(v.id)).toBe(0);
  expect((await state(v.name)).body).toMatchObject({ state: 'none', type: 'block' });
});

dbTest('an eligible drive: 202 running, one run at a time, the outcome recorded and read by another process', async () => {
  await serveShared();
  const v = await volume();
  const r = await convert(v.name, { to: 'shared' });
  const b = await r.json() as any;
  expect(r.status, JSON.stringify(b)).toBe(202);
  expect(b).toMatchObject({ volume_id: v.id, to: 'shared', state: 'running', result: null });
  expect(b.id).toMatch(/^vcr_/);

  // The run ends (this test has no gateway or file API, so the copy cannot
  // go through); the volume stays block and the outcome says where it stopped.
  const until = Date.now() + 60_000;
  let s = await state(v.name);
  while (s.body.state === 'running' && Date.now() < until) { await Bun.sleep(100); s = await state(v.name); }
  expect(s.status).toBe(200);
  expect(s.body).toMatchObject({ id: b.id, state: 'done', type: 'block' });
  expect(['failed', 'busy', 'blocked']).toContain(s.body.result);
  expect(s.body.detail).toBeTruthy();
  expect(s.body.finished_at).toBeTruthy();

  // A fresh process (another control plane, or this one after a restart)
  // reads the same run from the database.
  const script = `const { readConvertRun } = await import(${JSON.stringify(`${import.meta.dir}/../vol/convertVolume.ts`)});
    const r = await readConvertRun({ id: ${JSON.stringify(v.id)}, orgId: ${JSON.stringify(org)}, fsType: 'block' });
    console.log(JSON.stringify(r)); process.exit(0);`;
  const p = Bun.spawn(['bun', '-e', script], { env: { ...process.env, DATABASE_URL: dbUrl }, stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text();
  await p.exited;
  const fresh = JSON.parse(out.trim().split('\n').pop()!);
  expect(fresh).toMatchObject({ id: b.id, state: 'done', result: s.body.result });
}, 90_000);

dbTest('a run alive elsewhere refuses a second POST; one whose process died reads interrupted and a POST replaces it', async () => {
  await serveShared();
  const v = await volume();
  await pg`INSERT INTO volume_convert_runs (volume_id, id, org_id, target, state) VALUES (${v.id}, 'vcr_alive', ${org}, 'shared', 'running')`;
  const busy = await convert(v.name, { to: 'shared' });
  expect(busy.status).toBe(409);
  expect((await busy.json() as any).code).toBe('convert_in_progress');
  expect((await state(v.name)).body).toMatchObject({ id: 'vcr_alive', state: 'running' });

  await pg`UPDATE volume_convert_runs SET heartbeat_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
  expect((await state(v.name)).body).toMatchObject({ id: 'vcr_alive', state: 'interrupted', type: 'block' });
  // The flip had committed before the process died: done, converted.
  await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${v.id}`;
  expect((await state(v.name)).body).toMatchObject({ state: 'done', result: 'converted', type: 'sharedfs' });
  await pg`UPDATE volumes SET fs_type = 'block' WHERE id = ${v.id}`;

  const again = await convert(v.name, { to: 'shared' });
  const ab = await again.json() as any;
  expect(again.status, JSON.stringify(ab)).toBe(202);
  expect(ab.id).not.toBe('vcr_alive');
  expect(await runs(v.id)).toBe(1);
});

dbTest('an admin move holding the volume (its move lease) refuses the POST', async () => {
  await serveShared();
  const v = await volume();
  await pg`INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
           VALUES (${`drive-to-shared:${v.id}`}, 'd2s-admin-test', now(), now(), now() + interval '10 minutes')`;
  try {
    const r = await convert(v.name, { to: 'shared' });
    expect(r.status).toBe(409);
    expect((await r.json() as any).code).toBe('convert_in_progress');
    expect(await runs(v.id)).toBe(0);
  } finally {
    await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${v.id}`}`;
  }
});

dbTest('another org cannot start, dry-run or read a run of the volume', async () => {
  await serveShared();
  const v = await volume();
  await pg`INSERT INTO volume_convert_runs (volume_id, id, org_id, target, state, result) VALUES (${v.id}, 'vcr_mine', ${org}, 'shared', 'done', 'busy')`;
  for (const body of [{ to: 'shared' }, { to: 'shared', dry_run: true }]) {
    const r = await convert(v.id, body, theirs);
    expect(r.status).toBe(404);
    expect((await r.json() as any).code).toBe('volume_not_found');
  }
  const s = await state(v.id, theirs);
  expect(s.status).toBe(404);
  expect((await state(v.id)).body).toMatchObject({ id: 'vcr_mine', result: 'busy' });
});
