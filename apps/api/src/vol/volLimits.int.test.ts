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

dbTest('volMaxGiB rounds up to a size class through 1024 GiB; past 100 it needs a stored budget; past the largest it is refused', async () => {
  const { patchOrgOverride, volLimits, volLimitsDetail, VOL_SIZE_CLASSES_GIB } = await import('../config');
  expect([...VOL_SIZE_CLASSES_GIB]).toEqual([10, 50, 100, 250, 500, 1024]);
  await patchOrgOverride(orgId, { set: { tier: 'pro' }, unset: ['volMaxStoredGiB'] }, 'test');
  // No tier default moves: pro stays at 100.
  expect(volLimits(orgId).volMaxGiB).toBe(100);
  // Past the tier sizes the derived budget would grow with the class: refused without an explicit one.
  await expect(patchOrgOverride(orgId, { set: { volMaxGiB: 250 } }, 'test')).rejects.toThrow(/needs an explicit volMaxStoredGiB/);
  expect(volLimits(orgId).volMaxGiB).toBe(100);
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 4096 } }, 'test');
  for (const [asked, cls] of [[100, 100], [101, 250], [200, 250], [250, 250], [251, 500], [500, 500], [501, 1024], [1024, 1024]] as const) {
    await patchOrgOverride(orgId, { set: { volMaxGiB: asked } }, 'test');
    expect(volLimits(orgId).volMaxGiB).toBe(cls);
  }
  expect(volLimits(orgId)).toMatchObject({ volMaxGiB: 1024, volMaxStoredGiB: 4096 });
  expect(volLimitsDetail(orgId)).toMatchObject({ tier: 'pro', override: { volMaxGiB: 1024, volMaxStoredGiB: 4096 }, tierDefaults: { volMaxGiB: 100 } });
  // The budget cannot be dropped while the size stays past 100.
  await expect(patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'] }, 'test')).rejects.toThrow(/needs an explicit volMaxStoredGiB/);
  // Past the largest class the operator would get less than they stored: refused, and the map is unchanged.
  await expect(patchOrgOverride(orgId, { set: { volMaxGiB: 1025 } }, 'test')).rejects.toThrow(/volMaxGiB must be at most 1024/);
  expect(volLimits(orgId).volMaxGiB).toBe(1024);
  await patchOrgOverride(orgId, { unset: ['volMaxGiB', 'volMaxStoredGiB'] }, 'test');
  expect(volLimits(orgId).volMaxGiB).toBe(100);
});
