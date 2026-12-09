// Burst browsers on the real create route against a real Postgres (config.ts burstCpuMaxFor, seedBaker.ts
// SnapshotConfig.vcpus): a restore of the burst template's capture names its 4 threads to the host
// (restore_clone cpuMax) only for the browsers service's own create of an org granted it. A plain create
// naming the template, or a create of an org without the grant, restores it with no cpuMax, which the host
// caps at the sandbox's charge. Every one is charged its 2 vCPU: the row and the host's allocation.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import { flushAudit } from '../audit';
import { refreshStatefulTemplates } from '../seedBaker';
import { browserSpec } from '../browsers/image';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', host = '', tpl = '', seq = 0;
const NAME = browserSpec('headless', 'burst').template;
const keys = [K.ORG_OVERRIDES, K.BILLING_ENFORCED, K.STATEFUL_TEMPLATES];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_burst', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const browserId = () => `brw_${`01KZ${process.pid}${String(++seq).padStart(6, '0')}`.padEnd(26, '0').slice(0, 26)}`;
/** A create of the burst template: the browsers service's own (its in-process metadata) or a plain one. */
const create = (service: boolean) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: NAME, cpu: 2, ram_mb: 2048, disk_gb: 10, wait: false }),
}, service ? { __serviceMetadata: { browser_id: browserId() } } : undefined);
const command = async (sbx: string) => (await pg`SELECT op, payload FROM host_commands WHERE sandbox_id = ${sbx}`)[0];
async function grant(on: boolean) {
  const base = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [org]: { tier: 'enterprise', inflight: 1000, maxTotalCpu: 100000, maxTotalRamMb: 100000000, maxTotalDiskGb: 10000000, ...(on ? { browserCpuBurst: true } : {}) } }, 'burst-test');
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${1_000_000_000_000}, now())`;
  host = `host_burst_${process.pid}`;
  tpl = `tpl_burst_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'fr-par', 'tz', '203.0.113.97', 'ready', 100000, 100000000, 10000000, now(), now())`;
  await pg`UPDATE hosts SET proxy_reachable = true, metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3,
    snapshotTemplates: [{ name: `stateful-${tpl}` }] })} WHERE id = ${host}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, manifest_s3_key, capture, capture_condition, created_at)
           VALUES (${tpl}, ${NAME}, 'v1', '/x/vmlinux', ${`/x/${tpl}/rootfs.ext4`}, 2, 2048, 10, 'ready', NULL, ${`templates/${tpl}/manifest.json`}, 'stateful', ${pg.json({ cmd: 'true' })}, now())`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.BILLING_ENFORCED, true, 'burst-test');
  await setConfig(K.STATEFUL_TEMPLATES, true, 'burst-test');
  // The seed baker's resolution of the capture: 2 vCPU charged, taken at 4.
  await refreshStatefulTemplates();
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg.begin(async (t: any) => {
    await t`SET LOCAL session_replication_role = replica`;
    for (const tbl of ['host_commands', 'sandbox_billing_watermark', 'sandbox_idempotency_keys']) {
      await t`DELETE FROM ${t(tbl)} WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    }
    await t`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
    await t`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await t`DELETE FROM templates WHERE id = ${tpl}`;
    await t`DELETE FROM hosts WHERE id = ${host}`;
    await t`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  });
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'burst-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('the burst capture\'s threads reach the host only for the browsers service\'s create of a granted org; every one is charged 2 vCPU', async () => {
  const seen: Record<string, { op: string; cpuMax: unknown; cpu: unknown }> = {};
  for (const [label, granted, service] of [['granted browser', true, true], ['granted plain create', true, false], ['ungranted browser', false, true]] as const) {
    await grant(granted);
    const before = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    const r = await create(service); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    const [row] = await pg`SELECT cpu, ram_mb FROM sandboxes WHERE id = ${body.id}`;
    const after = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    expect([label, row.cpu, row.ram_mb, after - before]).toEqual([label, 2, 2048, 2]);
    seen[label] = { op: cmd.op, cpuMax: cmd.payload?.cpuMax, cpu: cmd.payload?.cpu };
  }
  expect(seen).toEqual({
    'granted browser': { op: 'sandbox.restore_clone', cpuMax: 4, cpu: 2 },
    'granted plain create': { op: 'sandbox.restore_clone', cpuMax: undefined, cpu: 2 },
    'ungranted browser': { op: 'sandbox.restore_clone', cpuMax: undefined, cpu: 2 },
  });
});
