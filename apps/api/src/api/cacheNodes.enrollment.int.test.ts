// Managed cache-node onboarding — discovery-mode mint, box inventory,
// admin plan approval, and register — against REAL Postgres.
//
// cacheNodes.lifecycle.int.test.ts already proves the legacy (both-supplied)
// mint -> register -> heartbeat -> drain -> disable -> delete path stays
// byte-identical. This suite proves the NEW discovery path specifically:
//   - discovery mint defers endpoint/capacity_bytes (both NULL until a plan
//     is approved), and a partial (one-but-not-both) mint is refused;
//   - the box's inventory POST is unauthenticated-by-anything-but-the-ctok,
//     does not consume the token, and voids any unapplied plan on re-post;
//   - plan approval is the ONLY place topology gets bound, is single-use,
//     and refuses a device or endpoint the box never actually reported;
//   - GET /cache-nodes synthesizes the right pending state at each step;
//   - register before a plan is approved is a distinct 409 from a topology
//     mismatch AFTER one is approved — the latter (existing, verbatim) check
//     still fires for a discovery-enrolled node exactly as it does today for
//     a legacy one.
//
// The suite owns a unique org/node/endpoint and removes every row it
// creates. Run:
//   DATABASE_URL=postgres://... bun test src/api/cacheNodes.enrollment.int.test.ts

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  cacheAgentBinaryPath,
  cacheNodesAdminRoute,
  cacheNodesInternalRoute,
} from './cacheNodes';
import { authenticate, __resetAdminOrgCacheForTests, type AuthCtx } from '../auth';
import { __clearAuthCacheForTests } from '../authCache';
import { resetCacheGrantSignerForTest } from '../cacheGrant';
import { resetCacheTopologyForTest } from '../cacheTopology';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

const AGENT_BIN_PATH = cacheAgentBinaryPath();
const AGENT_BIN_PREEXISTED = existsSync(AGENT_BIN_PATH);

let pg: ReturnType<typeof postgres> | null = null;
let adminOrgId = '';
let seq = 0;
const ownedNodes: string[] = [];
const uniq = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
type AuthApp = Hono<{ Variables: { auth: AuthCtx } }>;

const oldEnv = {
  adminOrgId: process.env.PT_ADMIN_ORG_ID,
  grantKey: process.env.PT_CACHE_GRANT_PRIVATE_KEY,
  grantKid: process.env.PT_CACHE_GRANT_ACTIVE_KID,
};

function restoreEnv(name: keyof typeof oldEnv, envName: string): void {
  const value = oldEnv[name];
  if (value === undefined) delete process.env[envName];
  else process.env[envName] = value;
}

function appWithAuth(prefix: string, route: any, auth: AuthCtx): AuthApp {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
  app.route(prefix, route);
  return app;
}

function adminApp(): AuthApp {
  return appWithAuth('/v1/admin', cacheNodesAdminRoute, {
    orgId: adminOrgId, apiKeyId: null, userId: 'cache-enrollment-int-test', role: 'admin',
  });
}

function internalApp(auth: AuthCtx): AuthApp {
  return appWithAuth('/internal/cache-nodes', cacheNodesInternalRoute, auth);
}

async function json(res: Response): Promise<any> { return await res.json() as any; }

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(20);
  adminOrgId = await makeOrg(pg);
  process.env.PT_ADMIN_ORG_ID = adminOrgId;
  process.env.PT_CACHE_GRANT_ACTIVE_KID = 'cache-enrollment-int';
  process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 91).toString('base64url');
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
  resetCacheTopologyForTest();
  if (!AGENT_BIN_PREEXISTED) {
    mkdirSync(dirname(AGENT_BIN_PATH), { recursive: true });
    writeFileSync(AGENT_BIN_PATH, 'stub cache-agent for cacheNodes.enrollment.int.test.ts\n');
  }
});

afterAll(async () => {
  resetCacheTopologyForTest();
  __clearAuthCacheForTests();
  if (!AGENT_BIN_PREEXISTED) { try { rmSync(AGENT_BIN_PATH); } catch {} }
  if (pg) {
    for (const id of ownedNodes) {
      await pg`DELETE FROM api_keys WHERE cache_node_id = ${id}`;
      await pg`DELETE FROM cache_node_bootstrap_tokens WHERE node_id = ${id}`;
      await pg`DELETE FROM cache_nodes WHERE id = ${id}`;
    }
    await pg`DELETE FROM audit_events WHERE org_id = ${adminOrgId}`;
    await cleanupOrg(pg, adminOrgId);
    await pg.end();
  }
  restoreEnv('adminOrgId', 'PT_ADMIN_ORG_ID');
  restoreEnv('grantKey', 'PT_CACHE_GRANT_PRIVATE_KEY');
  restoreEnv('grantKid', 'PT_CACHE_GRANT_ACTIVE_KID');
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
});

async function mintDiscovery(admin: AuthApp, nodeId: string, region: string, ttlSeconds?: number) {
  const res = await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      node_id: nodeId, label: 'enrollment integration cache', region,
      ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
    }),
  });
  return { res, body: await json(res) };
}

function inventoryBody(address: string) {
  return {
    agent_version: 'cache-agent/int',
    os: 'ubuntu-24.04', kernel: '6.8.0', ram_bytes: 34_359_738_368,
    devices: [{
      name: 'nvme0n1', by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK',
      serial: 'INT_TEST_SERIAL', wwn: '0x5000000000000abc',
      size_bytes: 4_000_787_030_016, model: 'INT-TEST-NVME',
      rotational: false, fstype: '', partition_table: '', mounted_at: '',
      holders: [], removable: false, is_os_disk: false,
    }],
    addresses: [{ iface: 'eth0', address, family: 'inet' as const, private: true }],
  };
}

describe('managed cache-node onboarding — discovery, inventory, plan approval', () => {
  dbTest('discovery mint defers topology; both-or-neither is refused', async () => {
    const nodeId = `cache_${uniq('disco')}`;
    const region = `region-${uniq('disco')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();

    const partial = await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, label: 'partial', region, endpoint: 'https://only-endpoint.example.test' }),
    });
    expect(partial.status).toBe(400);

    const { res: mint, body: enrollment } = await mintDiscovery(admin, nodeId, region);
    expect(mint.status).toBe(201);
    expect(enrollment.mode).toBe('discovery');
    expect(typeof enrollment.install_command).toBe('string');
    expect(enrollment.install_command).toContain('/install-cache-node.sh');
    expect(enrollment.install_command).toContain(nodeId);
    expect(enrollment.install_command).not.toContain(enrollment.token_returned_once);

    const [row] = await pg!`SELECT endpoint, capacity_bytes, plan FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.endpoint).toBeNull();
    expect(row.capacity_bytes).toBeNull();
    expect(row.plan).toBeNull();

    const list = await admin.request('/v1/admin/cache-nodes');
    const pending = (await json(list)).nodes.find((n: any) => n.token_id === enrollment.id);
    expect(pending).toMatchObject({ kind: 'pending', node_id: nodeId, state: 'awaiting_inventory', endpoint: null });
  });

  dbTest('inventory does not consume the token, a re-post voids an unapplied plan, and plan approval binds topology exactly once', async () => {
    const nodeId = `cache_${uniq('plan')}`;
    const region = `region-${uniq('plan')}`;
    const endpoint = `https://10.77.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();

    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const ctokAuth = await authenticate(enrollment.token_returned_once, 'internal');
    expect(ctokAuth).toMatchObject({ role: 'cache', cacheNodeId: nodeId });
    const enroll = internalApp(ctokAuth!);

    // Endpoint must match a reported NIC / the inventory source IP — before
    // ANY inventory exists, plan approval refuses for lack of inventory.
    const noInventory = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(noInventory.status).toBe(400);
    expect((await json(noInventory)).error).toContain('no inventory');

    const postInventory = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inventoryBody(endpointHost)),
    });
    expect(postInventory.status).toBe(200);
    const [afterInventory] = await pg!`SELECT used_at, inventory_source_ip FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(afterInventory.used_at).toBeNull(); // does NOT consume the token

    const pendingAfterInventory = (await json(await admin.request('/v1/admin/cache-nodes')))
      .nodes.find((n: any) => n.token_id === enrollment.id);
    expect(pendingAfterInventory.state).toBe('awaiting_plan');

    // Wrong device fingerprint (by-id the box never reported).
    const wrongDevice = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-DOES_NOT_EXIST', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(wrongDevice.status).toBe(400);
    expect((await json(wrongDevice)).error).toContain('not present in the reported inventory');

    // Endpoint the box never reported (no matching NIC, not the source IP).
    const wrongEndpoint = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: 'https://203.0.113.250:8443', capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(wrongEndpoint.status).toBe(400);
    expect((await json(wrongEndpoint)).error).toContain('endpoint must match');

    // Bare sdX device path is refused by validation, never reaches the DB.
    const bareDevicePath = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/nvme0n1', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(bareDevicePath.status).toBe(400);

    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000, filesystem_label: 'ptcache',
      }),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved).toMatchObject({ ok: true, node_id: nodeId, endpoint, capacity_bytes: 4_000_000_000_000 });
    expect(approved.plan).toMatchObject({ device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', filesystem_label: 'ptcache' });

    // Double approval — same or different body — is refused once plan is set.
    const secondApproval = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(secondApproval.status).toBe(409);
    expect((await json(secondApproval)).error).toContain('already approved');

    // GET .../plan — polled by the box, never carries a secret.
    const planPoll = await enroll.request('/internal/cache-nodes/enrollment/plan');
    const planPollBody = await json(planPoll);
    expect(planPollBody).toMatchObject({ status: 'approved', endpoint, capacity_bytes: 4_000_000_000_000, node_id: nodeId });
    expect(JSON.stringify(planPollBody)).not.toContain('pt_live_');
    expect(JSON.stringify(planPollBody)).not.toContain('ctok_');

    // A re-post of inventory (box re-probing) voids the approved-but-unapplied plan.
    const reInventory = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inventoryBody(endpointHost)),
    });
    expect(reInventory.status).toBe(200);
    const [afterReInventory] = await pg!`SELECT plan FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(afterReInventory.plan).toBeNull();
    expect((await json(await enroll.request('/internal/cache-nodes/enrollment/plan')))).toMatchObject({ status: 'awaiting_plan' });

    // Re-approve after the void, then use stage + register to finish the flow.
    const reapprove = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(reapprove.status).toBe(200);

    const stage = await enroll.request('/internal/cache-nodes/enrollment/stage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'formatting /dev/disk/by-id/nvme-INT_TEST_DISK (ext4)' }),
    });
    expect(stage.status).toBe(200);
    const stagedPending = (await json(await admin.request('/v1/admin/cache-nodes')))
      .nodes.find((n: any) => n.token_id === enrollment.id);
    expect(stagedPending.state).toBe('installing');
    expect(stagedPending.install_stage).toContain('formatting');

    // Register with a MISMATCHED endpoint still hits the existing, verbatim
    // topology-mismatch 409 — moving topology binding to plan approval did
    // not touch this check.
    const mismatchedRegister = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', endpoint: 'https://10.250.1.1:8443', capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(mismatchedRegister.status).toBe(409);
    expect(await json(mismatchedRegister)).toMatchObject({
      error: 'cache node topology does not match enrollment token',
      expected_endpoint: endpoint,
    });

    const register = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', endpoint, capacity_bytes: 4_000_000_000_000,
        spki_pin_sha256: 'AB'.repeat(32).toLowerCase(),
      }),
    });
    expect(register.status).toBe(201);
    const registered = await json(register);
    expect(registered.node.endpoint).toBe(endpoint);

    const [nodeRow] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(nodeRow.metadata.spkiPin).toBe('ab'.repeat(32));
  });

  dbTest('endpoint collision at plan-approval time is refused', async () => {
    const nodeA = `cache_${uniq('coll-a')}`;
    const nodeB = `cache_${uniq('coll-b')}`;
    const region = `region-${uniq('coll')}`;
    const sharedEndpoint = `https://10.88.${(seq % 250) + 1}.5:8443`;
    const sharedHost = new URL(sharedEndpoint).hostname;
    ownedNodes.push(nodeA, nodeB);
    const admin = adminApp();

    const { body: enrollA } = await mintDiscovery(admin, nodeA, region);
    const enrollAppA = internalApp((await authenticate(enrollA.token_returned_once, 'internal'))!);
    await enrollAppA.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(sharedHost)),
    });
    const approveA = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollA.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: sharedEndpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approveA.status).toBe(200);

    const { body: enrollB } = await mintDiscovery(admin, nodeB, region);
    const enrollAppB = internalApp((await authenticate(enrollB.token_returned_once, 'internal'))!);
    await enrollAppB.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(sharedHost)),
    });
    const approveB = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollB.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: sharedEndpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approveB.status).toBe(409);
    expect((await json(approveB)).error).toContain('endpoint already has an unused enrollment token');
  });

  dbTest('a plan approval is refused within 15 minutes of the token expiring', async () => {
    const nodeId = `cache_${uniq('exp')}`;
    const region = `region-${uniq('exp')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region, 60); // 1 minute TTL

    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: 'https://10.1.2.3:8443', capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('expires too soon');
  });

  dbTest('register before a plan is approved is a distinct 409, not a null-endpoint topology mismatch', async () => {
    const nodeId = `cache_${uniq('early')}`;
    const region = `region-${uniq('early')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);

    const register = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_version: 'cache-agent/int', endpoint: 'https://10.9.9.9:8443', capacity_bytes: 1_000_000_000 }),
    });
    expect(register.status).toBe(409);
    const body = await json(register);
    expect(body.error).toBe('enrollment plan not yet approved');
    expect(body.expected_endpoint).toBeUndefined();

    const [tokenRow] = await pg!`SELECT used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(tokenRow.used_at).toBeNull();
  });

  dbTest('the agent-binary route is ctok-gated and streams the sha256 the CP computed', async () => {
    const nodeId = `cache_${uniq('bin')}`;
    const region = `region-${uniq('bin')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);

    const unauth = internalApp({ orgId: adminOrgId, apiKeyId: null, role: 'org' } as AuthCtx);
    const denied = await unauth.request('/internal/cache-nodes/enrollment/agent-binary');
    expect(denied.status).toBe(403);

    const res = await enroll.request('/internal/cache-nodes/enrollment/agent-binary');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-platinum-agent-sha256')).toMatch(/^[0-9a-f]{64}$/);
    const bytes = await res.arrayBuffer();
    const onDisk = await Bun.file(AGENT_BIN_PATH).arrayBuffer();
    expect(Buffer.from(bytes).equals(Buffer.from(onDisk))).toBe(true);
  });
});

// "Use existing storage" — contract addendum. Real bare-metal boxes have no
// blank disk (every disk is a RAID1 member carrying the OS), but hundreds of
// GB free on /. Directory-mode plans format nothing: no device fingerprint,
// no mkfs, no mount, no fstab. Everything about locks/binding/expiry/the
// register-time 409 is shared with device mode and already proven above;
// these tests are specifically the new target_kind branch.
function filesystemsInventory(address: string, filesystems: Array<Record<string, unknown>>) {
  return { ...inventoryBody(address), filesystems };
}

function directoryFs(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    mount: '/data', fstype: 'ext4', size_bytes: 900_000_000_000, avail_bytes: 650_000_000_000,
    is_root: false, read_only: false, ...overrides,
  };
}

function directoryPlan(endpoint: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    target_kind: 'directory', mount: '/data', data_root: '/data/platinum-cache-l2',
    endpoint, capacity_bytes: 390_000_000_000, // 60% of the 650 GB avail_bytes above
    ...overrides,
  };
}

describe('managed cache-node onboarding — directory-mode ("use existing storage") plan approval', () => {
  async function mintAndInventory(nodeIdPrefix: string, filesystems: Array<Record<string, unknown>>) {
    const nodeId = `cache_${uniq(nodeIdPrefix)}`;
    const region = `region-${uniq(nodeIdPrefix)}`;
    const endpoint = `https://10.66.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    const inv = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(filesystemsInventory(endpointHost, filesystems)),
    });
    expect(inv.status).toBe(200);
    return { admin, enroll, enrollment, nodeId, endpoint };
  }

  dbTest('directory-mode approval happy path: no device fields, plan persists target_kind + mount + data_root', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-ok', [directoryFs()]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint)),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved.plan).toMatchObject({ target_kind: 'directory', mount: '/data', data_root: '/data/platinum-cache-l2' });
    expect(approved.plan.device_by_id).toBeUndefined();
  });

  dbTest('capacity over 70% of the reported available bytes is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-cap', [directoryFs()]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      // 500 GB > 70% of the 650 GB avail_bytes (455 GB).
      body: JSON.stringify(directoryPlan(endpoint, { capacity_bytes: 500_000_000_000 })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('70%');
  });

  dbTest('a mount the box never reported is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-mnt', [directoryFs({ mount: '/data' })]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { mount: '/srv', data_root: '/srv/platinum-cache-l2' })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('not present in the reported filesystems');
  });

  dbTest('a read-only filesystem is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-ro', [directoryFs({ read_only: true })]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint)),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('read-only');
  });

  dbTest('a data_root that is exactly a reported mount point is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-mp', [
      directoryFs(),
      directoryFs({ mount: '/data/sub', size_bytes: 1_000_000, avail_bytes: 1_000_000 }),
    ]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { data_root: '/data/sub' })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('mount point');
  });

  dbTest('a relative or `..`-traversal data_root is refused before it ever reaches the DB', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-bad-path', [directoryFs()]);

    const relative = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { data_root: 'relative/path' })),
    });
    expect(relative.status).toBe(400);

    const traversal = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { data_root: '/data/../etc' })),
    });
    expect(traversal.status).toBe(400);
  });

  dbTest('a device-mode body with no target_kind still defaults to device and persists exactly as before the addendum', async () => {
    const nodeId = `cache_${uniq('dev-default')}`;
    const region = `region-${uniq('dev-default')}`;
    const endpoint = `https://10.44.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(endpointHost)),
    });

    // No target_kind field at all — the pre-addendum request shape.
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved.plan.target_kind).toBe('device');
    expect(approved.plan.mount).toBeUndefined();
    expect(approved.plan.data_root).toBeUndefined();
    expect(approved.plan.device_by_id).toBe('/dev/disk/by-id/nvme-INT_TEST_DISK');
  });
});
