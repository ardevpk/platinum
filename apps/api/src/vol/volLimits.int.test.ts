// Volume limits against a real schema: the count and stored-bytes checks
// follow the org's tier, a per-org override wins over the tier, and the ultra
// tier has no count cap even when the stored limits.tiers map predates it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newVolumeId } from './paths';

const pg = intPg();
const GIB = 1024 ** 3;
let orgId = '';
let host = '';
const vols: string[] = [];
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ('limits.org_overrides', 'limits.tiers')` as any;
  const { setConfig, K } = await import('../config');
  // A stored tier map without ultra, as every deployment that saved its tiers has.
  await setConfig(K.TIERS, { free: { inflight: 10 } }, 'volLimits.int.test');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) await pg`DELETE FROM volumes WHERE id = ${v}`;
  await pg`DELETE FROM app_config WHERE key IN ('limits.org_overrides', 'limits.tiers')`;
  for (const row of saved) {
    await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES (${row.key}, ${pg.json(row.value as any)}, NOW(), ${row.updated_by})`;
  }
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, orgId);
  const { loadConfig } = await import('../config');
  await loadConfig();
  await pg.end();
});

async function volume(uniqueBytes = 0): Promise<any> {
  const id = newVolumeId();
  vols.push(id);
  const [row] = await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, unique_bytes)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'c'.repeat(64)}, ${host}, 1, 1, ${uniqueBytes})
           RETURNING *`;
  return { ...row, orgId, maxBytes: GIB, sizeGb: 1, uniqueBytes, name: row!.name };
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.code}:${e.extra?.limit ?? ''}`);

dbTest('count and stored-bytes limits follow the tier, and an override wins over it', async () => {
  const { patchOrgOverride, volLimits } = await import('../config');
  const { assertCountQuota, assertStoredBudget } = await import('./service');
  const { db } = await import('../db/client');
  const count = () => code(db.transaction(async (tx: any) => assertCountQuota(tx, orgId)));

  // free: 3 volumes.
  for (let i = 0; i < 3; i++) await volume();
  expect(await count()).toBe('quota_exceeded:volumes');

  // An override raises the count on the same tier.
  await patchOrgOverride(orgId, { set: { volMaxCount: 5 } }, 'test');
  expect(await count()).toBe('ok');

  // Ultra (absent from the stored tier map) is uncapped, but the override still wins.
  await patchOrgOverride(orgId, { set: { tier: 'ultra' } }, 'test');
  expect(volLimits(orgId).volMaxCount).toBe(5);
  await patchOrgOverride(orgId, { unset: ['volMaxCount'] }, 'test');
  expect(volLimits(orgId)).toMatchObject({ volMaxCount: null, volMaxStoredGiB: 51200, volMaxMountsPerSandbox: 8 });
  for (let i = 0; i < 4; i++) await volume();
  expect(await count()).toBe('ok');

  // Stored bytes: an override below what the org would hold refuses the write.
  const v = await volume(0);
  expect(await code(assertStoredBudget(v, 2 * GIB))).toBe('ok');
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 1 } }, 'test');
  expect(await code(assertStoredBudget(v, 2 * GIB))).toBe('quota_exceeded:stored_bytes');
  // 0 = unlimited.
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 0 } }, 'test');
  expect(volLimits(orgId).volMaxStoredGiB).toBeNull();
  expect(await code(assertStoredBudget(v, 2 * GIB))).toBe('ok');
});

dbTest('a size class past 100 GiB is reached only by an org override, never by a tier', async () => {
  const { patchOrgOverride, setConfig, volLimits, K } = await import('../config');
  await patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'], set: { tier: 't2' } }, 'test');
  // A stored tier past 100 resolves to 100, as it did before the larger classes.
  await setConfig(K.TIERS, { free: { inflight: 10 }, t2: { volMaxGiB: 5000 } }, 'volLimits.int.test');
  expect(volLimits(orgId).volMaxGiB).toBe(100);
  // An override below 1 TiB resolves to 100 too; one that covers a class takes it.
  const at = async (gib: number) => {
    await patchOrgOverride(orgId, { set: { volMaxGiB: gib } }, 'test');
    return volLimits(orgId).volMaxGiB;
  };
  expect(await at(60)).toBe(100);
  expect(await at(500)).toBe(100);
  const storedAt100 = volLimits(orgId).volMaxStoredGiB;
  expect(await at(1024)).toBe(1024);
  // The derived stored-bytes budget does not grow with a class past 100.
  expect(await at(10485760)).toBe(10485760);
  expect(volLimits(orgId).volMaxStoredGiB).toBe(storedAt100);
  expect(await at(1024)).toBe(1024);
  expect(await at(20000)).toBe(16384);
  expect(await at(10485760)).toBe(10485760);
  expect(await at(2 ** 30)).toBe(10485760);
  await patchOrgOverride(orgId, { unset: ['volMaxGiB'] }, 'test');
  await setConfig(K.TIERS, { free: { inflight: 10 } }, 'volLimits.int.test');
});
