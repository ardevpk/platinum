// The sandbox API on a sealed browser's sandbox, against the real sandboxes and volume routes and
// real rows. A browser started from a sealed profile has that profile on its disk, so every public
// route that reads, writes or copies the disk, or runs code in it, answers 403 profile_sealed for
// that sandbox, to a full key and an admin key alike (sealedSandboxGate.ts). The same requests on an
// untagged sandbox reach the route's own answer. What the browsers service itself sends (expose of
// the browser's own CDP port, rotate, pause, resume, delete, reads) still passes.
//
// Installs a module mock: run in its own process (scripts/test-files.sh does).
//
// Run:
//   DATABASE_URL=... bun test src/api/sandboxes.sealedGate.int.test.ts
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from '../test/factories';

// The guest, for the one positive control below: an exec that reaches it answers this.
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async () => ({ ok: true, exit_code: 0, stdout: 'reached-the-guest\n', stderr: '' }),
}));
const { sandboxesRoute } = await import('./sandboxes');
const { sandboxVolumesRoute } = await import('./volumes');
const { internalRequest } = await import('../compat/core/dispatch');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
let SEALED = '', OPEN = '';
const BRW = (n: number) => `brw_01KZ0000000000000000000G${String(n).padStart(2, '0')}`;
const PROFILE = 'bpf_01KZ0000000000000000000GTE';

type Who = 'full' | 'admin';
const authOf = (who: Who) => (who === 'admin'
  ? { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null }
  : { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_sealed_gate', userId: null, scopes: ['*'] }) as any;
const appFor = (who: Who) => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', authOf(who)); await next(); });
  // As server.ts mounts them: the volume routes first.
  app.route('/v1/sandboxes', sandboxVolumesRoute);
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const req = async (who: Who, method: string, path: string, body?: unknown, raw?: string) => {
  const res = await appFor(who).request(path, {
    method,
    headers: { 'content-type': raw !== undefined ? 'application/octet-stream' : 'application/json' },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const body = (metadata?: Record<string, unknown>) => ({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...(metadata ? { metadata } : {}) });

// Every request the seal refuses: [method, path under /v1/sandboxes/:id, body, raw body].
const PROFILE_FILE = '/var/lib/platinum-browser/profile/Default/Cookies';
const REFUSED: [string, string, unknown?, string?][] = [
  ['POST', '/exec', { cmd: ['cat', PROFILE_FILE] }],
  ['POST', '/run-code', { code: 'print(1)', lang: 'python' }],
  ['POST', '/processes', { cmd: ['sleep', '1'] }],
  ['GET', '/processes'],
  ['POST', '/schedules', { cron: '* * * * *', cmd: ['true'] }],
  ['GET', '/terminal'],
  ['GET', `/files?path=${encodeURIComponent(PROFILE_FILE)}`],
  ['PUT', '/files?path=/tmp/x', undefined, 'payload'],
  ['PUT', '/files/atomic?path=/tmp/x', undefined, 'payload'],
  ['GET', `/files/stat?path=${encodeURIComponent(PROFILE_FILE)}`],
  ['GET', '/files/list?path=/var/lib/platinum-browser/profile'],
  ['GET', '/files/find?path=/&pattern=Cookies'],
  ['GET', '/files/grep?path=/var/lib&pattern=sid'],
  ['GET', '/files/watch?path=/tmp'],
  ['DELETE', '/files?path=/tmp/x'],
  ['POST', '/files/replace', { path: '/tmp/x', old: 'a', new: 'b' }],
  ['POST', '/files/mkdir?path=/tmp/d'],
  ['POST', '/ssh-keys', { keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ0000000000000000000000000000000000000000000 x'] }],
  ['PATCH', '/env', { set: { NODE_OPTIONS: '--require /tmp/x.js' } }],
  ['POST', '/snapshot', {}],
  ['GET', '/snapshots'],
  ['POST', '/restore', { snapshot_id: 'snap_x' }],
  ['POST', '/fork', {}],
  ['POST', '/clone', {}],
  ['POST', '/backup', {}],
  ['POST', '/restore-from-backup', {}],
  ['POST', '/expose', { port: 8080 }],
  ['POST', '/expose', { port: 3000, public: true }],
  ['POST', '/expose', { port: 3000, protocol: 'tcp' }],
  ['POST', '/volumes/data', { volume: 'vol_x' }],
  ['DELETE', '/volumes/data'],
  ['POST', '/volumes/data/commit', {}],
  ['POST', '/volumes/data/pull', {}],
  ['POST', '/layout', { work: { size_gb: 10 } }],
  // Operator routes: a guest-staged binary run as PID 1, and a guest file read.
  ['POST', '/agent/upgrade', { path: '/var/lib/platinum-browser/downloads/agent', sha256: 'a'.repeat(64) }],
  ['GET', '/logs'],
];
// What the browsers service sends through the sandbox route for a browser (browsers/service.ts
// sbxCall; browsers.sealedCompose.int.test.ts asserts it sends nothing else), and the reads.
const SERVICE: [string, string, unknown?][] = [
  ['GET', ''],
  ['POST', '/expose', { port: 3000, public: false }],
  ['DELETE', '/expose/3000'],
  ['POST', '/pause', {}],
  ['POST', '/resume', {}],
  ['GET', '/metrics'],
];
const sealedAnswer = (r: { status: number; body: any }) => r.status === 403 && r.body?.code === 'profile_sealed';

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
  const sealed = await internalRequest<any>(authOf('full'), 'POST', '/', body(), undefined,
    { browser_id: BRW(1), browser_profile_id: PROFILE, browser_profile_sealed: true });
  const open = await internalRequest<any>(authOf('full'), 'POST', '/', body(), undefined, { browser_id: BRW(2), browser_profile_id: PROFILE });
  expect([sealed.status, open.status]).toEqual([201, 201]);
  SEALED = sealed.body.id; OPEN = open.body.id;
  // Both stopped: an untagged sandbox's route then answers its own refusal (not running, or busy)
  // without reaching a guest that no host runs here.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id IN ${pg([SEALED, OPEN])}`;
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

dbTest('every disk, copy and code route answers 403 profile_sealed on a sealed browser\'s sandbox, to a full key and an admin key', async () => {
  expect((await pg!`SELECT metadata->'browser_profile_sealed' AS s FROM sandboxes WHERE id = ${SEALED}`)[0].s).toBe(true);
  const missed: string[] = [];
  for (const who of ['full', 'admin'] as const) {
    for (const [method, path, b, raw] of REFUSED) {
      const r = await req(who, method, `/v1/sandboxes/${SEALED}${path}`, b, raw);
      if (!sealedAnswer(r)) missed.push(`${who} ${method} ${path} -> ${r.status} ${r.body?.code ?? r.text.slice(0, 60)}`);
      else expect(r.body.error).toContain('/v1/browsers');
    }
  }
  expect(missed).toEqual([]);
}, 120_000);

dbTest('the same requests on an untagged sandbox reach the route\'s own answer, never the seal\'s', async () => {
  const sealedThere: string[] = [];
  const answers: string[] = [];
  for (const [method, path, b, raw] of REFUSED) {
    const r = await req('full', method, `/v1/sandboxes/${OPEN}${path}`, b, raw);
    answers.push(`${method} ${path} -> ${r.status} ${r.body?.code ?? ''}`);
    if (sealedAnswer(r) || r.body?.code === 'profile_sealed') sealedThere.push(answers[answers.length - 1]);
  }
  if (process.env.SEALED_GATE_SHOW) console.log(answers.join('\n'));
  expect(sealedThere).toEqual([]);
  expect(answers).toHaveLength(REFUSED.length);
}, 120_000);

dbTest('running, an untagged sandbox runs the command; the sealed one refuses the same request', async () => {
  await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.200.0.9' WHERE id IN ${pg!([SEALED, OPEN])}`;
  // Past the route's one-second row cache, which still holds the stopped rows.
  await Bun.sleep(1100);
  try {
    const open = await req('full', 'POST', `/v1/sandboxes/${OPEN}/exec`, { cmd: ['echo', 'x'] });
    expect([open.status, open.body?.code ?? null, open.body?.result?.stdout]).toEqual([200, null, 'reached-the-guest\n']);
    const sealed = await req('full', 'POST', `/v1/sandboxes/${SEALED}/exec`, { cmd: ['echo', 'x'] });
    expect(sealedAnswer(sealed)).toBe(true);
  } finally {
    await pg!`UPDATE sandboxes SET state = 'stopped', internal_ip = NULL WHERE id IN ${pg!([SEALED, OPEN])}`;
  }
}, 60_000);

dbTest('a tag that arrives after an expose read is honoured by the next expose: an absent tag is never cached', async () => {
  // A browser sandbox whose tag comes later (browsers/sealTags.ts, from any control plane).
  const late = await internalRequest<any>(authOf('full'), 'POST', '/', body(), undefined, { browser_id: BRW(3), browser_profile_id: PROFILE });
  expect(late.status).toBe(201);
  const id = late.body.id as string;
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  for (const b of [{ port: 3000, public: true }, { port: 3000, protocol: 'tcp' }]) {
    expect(sealedAnswer(await req('full', 'POST', `/v1/sandboxes/${id}/expose`, b))).toBe(false);
  }
  // Tagged by another process: nothing in this one was told.
  await pg!`UPDATE sandboxes SET metadata = metadata || '{"browser_profile_sealed": true}'::jsonb WHERE id = ${id}`;
  for (const b of [{ port: 3000, public: true }, { port: 3000, protocol: 'tcp' }, { port: 8080 }]) {
    expect(sealedAnswer(await req('full', 'POST', `/v1/sandboxes/${id}/expose`, b))).toBe(true);
  }
}, 60_000);

dbTest('an admin cannot make a template from a snapshot of a sealed browser\'s sandbox; from an untagged one it can', async () => {
  const { templatesRoute } = await import('./templates');
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', authOf('admin')); await next(); });
  app.route('/v1/templates', templatesRoute);
  const snap = async (sandboxId: string) => {
    const sid = `snap_${sandboxId.slice(-10)}_${Date.now().toString(36)}`;
    await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes)
              VALUES (${sid}, ${sandboxId}, ${`/var/platinum/data/snapshots/${sandboxId}/${sid}/rootfs-template.ext4`}, 'unsigned-v1', 1, 1)`;
    return sid;
  };
  const make = async (snapshotId: string) => {
    const res = await app.request('/v1/templates/from-snapshot', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ snapshot_id: snapshotId, name: `sealed-gate-${snapshotId.slice(-12).toLowerCase()}` }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const sealed = await make(await snap(SEALED));
  expect(sealedAnswer(sealed)).toBe(true);
  const open = await make(await snap(OPEN));
  expect(open.status).toBe(201);
  await pg!`DELETE FROM templates WHERE id = ${open.body.id}`;
  // The refused one made no template: only the test's own template is left in the org.
  expect((await pg!`SELECT id FROM templates WHERE org_id = ${ORG}`).map((r: any) => r.id)).toEqual([TPL]);
}, 60_000);

dbTest('what the browsers service sends, and the reads, still pass on a sealed browser\'s sandbox; delete last', async () => {
  const refused: string[] = [];
  for (const [method, path, b] of SERVICE) {
    const r = await req('full', method, `/v1/sandboxes/${SEALED}${path}`, b);
    if (sealedAnswer(r) || r.status === 403) refused.push(`${method} ${path} -> ${r.status} ${r.body?.code}`);
  }
  expect(refused).toEqual([]);
  const list = await req('full', 'GET', '/v1/sandboxes?limit=200');
  expect(list.status).toBe(200);
  expect(JSON.stringify(list.body)).toContain(SEALED);
  // The volume list is a read: open too.
  expect(sealedAnswer(await req('full', 'GET', `/v1/sandboxes/${SEALED}/volumes`))).toBe(false);
  const del = await internalRequest<any>(authOf('full'), 'DELETE', `/${SEALED}`);
  expect(del.status === 403 && del.body?.code === 'profile_sealed').toBe(false);
  expect(del.status).toBeLessThan(400);
}, 120_000);
