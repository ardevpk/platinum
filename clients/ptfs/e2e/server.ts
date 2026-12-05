// A local stack for ptfs end-to-end runs: the control plane's real volume
// routes (apps/api/src/api/volumes.ts) and schema, over a real `sharedfs
// metad` with its file API (memory store, local chunks). Only the auth
// middleware is a stand-in: PTFS_E2E_TOKEN is a full-access key and
// PTFS_E2E_RO_TOKEN a volumes:read one (non-GET answers 403
// insufficient_scope, as server.ts's scope gate does).
//
//   cd apps/api && DATABASE_URL=postgres://localhost:5432/<migrated db> \
//     PTFS_E2E_TOKEN=... PTFS_E2E_RO_TOKEN=... bun ../../clients/ptfs/e2e/server.ts
//
// Prints one JSON line {"url", "volume"} (never a token) and serves until
// killed. Not for production: it has no real auth.
process.env.NODE_ENV ??= 'test';
process.env.PT_S3_BUCKET ??= 'pt-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:1';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const api = '../../../apps/api/src';
const { intPg } = await import(`${api}/test/integration`);
const { makeHost, makeOrg } = await import(`${api}/test/factories`);
const { loadConfig } = await import(`${api}/config`);
const { startTestMetad } = await import(`${api}/test/sharedfsMetad`);
const { Hono } = await import('../../../apps/api/node_modules/hono');
const { volumesRoute } = await import(`${api}/api/volumes`);
const { STREAMED_BODY_MAX_BYTES } = await import(`${api}/limits`);

const full = process.env.PTFS_E2E_TOKEN;
const ro = process.env.PTFS_E2E_RO_TOKEN;
if (!full) throw new Error('set PTFS_E2E_TOKEN');

await loadConfig();
const pg = intPg();
const orgId = await makeOrg(pg);
const hostId = await makeHost(pg);
const beat = () => pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() WHERE id = ${hostId}`;
await beat();
setInterval(() => { beat().then(() => {}, (e: unknown) => console.error("heartbeat", e)); }, 30_000);
const metad = await startTestMetad();

const app = new Hono();
app.use('*', async (c: any, next: any) => {
  const tok = (c.req.header('authorization') ?? '').replace(/^Bearer /, '');
  if (tok !== full && (!ro || tok !== ro)) return c.json({ code: 'unauthorized', error: 'bad key' }, 401);
  if (tok === ro && c.req.method !== 'GET') return c.json({ code: 'insufficient_scope', error: 'this key may only read volumes' }, 403);
  c.set('auth', { orgId, apiKeyId: null, userId: `usr_${orgId}`, role: 'org', scopes: tok === ro ? ['volumes:read'] : ['*'] });
  await next();
});
app.route('/v1/volumes', volumesRoute);

const srv = Bun.serve({ port: Number(process.env.PORT ?? 0), hostname: '127.0.0.1', fetch: app.fetch, idleTimeout: 255, maxRequestBodySize: STREAMED_BODY_MAX_BYTES });
const url = `http://127.0.0.1:${srv.port}`;
const cr = await app.request('/v1/volumes', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${full}` }, body: JSON.stringify({ name: 'ptfs-e2e', type: 'sharedfs' }) });
if (cr.status !== 201) throw new Error(`create volume: ${cr.status} ${await cr.text()}`);
console.log(JSON.stringify({ url, volume: 'ptfs-e2e', org: orgId }));

const stop = async () => {
  metad.stop();
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
