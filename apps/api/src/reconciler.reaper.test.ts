// Negative-balance reaper — against the real DB (throwaway org/host/sandbox,
// cleaned after). Exists because the adversarial audit caught a driver-level
// bug the unit layer couldn't: `= ANY(${jsArray})` throws with this postgres
// stack, so the allowlisted (pilot!) rollout crashed the reaper every cycle.
// These tests run reapNegativeBalances with a NON-EMPTY allowlist for real.
// Flags are DI'd (ReapFlags) so the process-global config cache stays
// untouched; enfSince is pinned to epoch so the app_config timestamps of the
// live dev DB can't mask the grace logic under test.

import { test, expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { url } from './db/client';
import { reapNegativeBalances, type ReapFlags } from './reconciler';

const DB_OK = await (async () => {
  try {
    const probe = postgres(url, { max: 1, connect_timeout: 3, idle_timeout: 1 });
    await probe`SELECT 1`;
    await probe.end();
    return true;
  } catch { return false; }
})();
if (!DB_OK) console.warn('[reconciler.reaper.test] no DB reachable — skipping');
const t = (name: string, fn: () => Promise<void>) => test.skipIf(!DB_OK)(name, fn);

const SUF = `${process.pid}${Date.now() % 100000}`;
const ORG = `org_reaptest_${SUF}`;
const HOST = `host_reaptest_${SUF}`;
const SBX = `sbx_reaptest_${SUF}`;
const TPL = `tpl_reaptest_${SUF}`;
const EPOCH = new Date(0);
const FLAGS = (over: Partial<ReapFlags> = {}): ReapFlags =>
  ({ enforced: true, allowlist: null, graceMin: 60, enfSince: EPOCH, ...over });

let pg: ReturnType<typeof postgres> | null = null;
const state = async () => (await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0]?.state;
const reset = async (negHoursAgo: number | null) => {
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${SBX}`;
  await pg!`UPDATE credit_accounts SET balance_micros = -500000,
            negative_since = ${negHoursAgo == null ? null : new Date(Date.now() - negHoursAgo * 3600_000)}
            WHERE org_id = ${ORG}`;
};

beforeAll(async () => {
  if (!DB_OK) return;
  pg = postgres(url, { max: 2 });
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${ORG}, 'reap test', ${ORG}, now())`;
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${ORG}, -500000, now())`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.97', 'draining', 0, 0, 0, now(), now())`;
  // A fresh test DB has no templates and the sandbox FKs to one; provision a
  // throwaway template so the box actually inserts. (Was `SELECT id FROM
  // templates LIMIT 1`, which silently inserted nothing on an empty DB → the
  // sandbox row never existed and state() read undefined.)
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state)
           VALUES (${TPL}, 'reap test', '1', '/k', '/r', 1, 512, 2, 'ready')`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
           VALUES (${SBX}, ${ORG}, ${TPL}, ${HOST}, 'running', 1, 512, 2, now())`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg.end();
});

t('non-empty allowlist including the org: query RUNS (no ANY-binding throw) and stops the box', async () => {
  await reset(2);
  await reapNegativeBalances(FLAGS({ allowlist: [ORG, 'org_other'] }));
  expect(await state()).toBe('stopping');
});

t('non-empty allowlist EXCLUDING the org: box survives', async () => {
  await reset(2);
  await reapNegativeBalances(FLAGS({ allowlist: ['org_other'] }));
  expect(await state()).toBe('running');
});

t('malformed allowlist entries degrade to matches-nothing, never a throw', async () => {
  await reset(2);
  await reapNegativeBalances(FLAGS({ allowlist: ["bad'value; DROP--", '{}', ORG] as any }));
  expect(await state()).toBe('stopping');   // valid entry still matched, junk ignored
});

t('within grace: survives; past grace: stopped', async () => {
  await reset(0.5);                                    // 30min negative, 60min grace
  await reapNegativeBalances(FLAGS());
  expect(await state()).toBe('running');
  await reset(2);
  await reapNegativeBalances(FLAGS());
  expect(await state()).toBe('stopping');
});

t('scope-transition anchor: fresh enfSince restarts the grace clock (no instant mass-stop on flag re-enable)', async () => {
  await reset(24 * 21);                                // negative_since three weeks old
  await reapNegativeBalances(FLAGS({ enfSince: new Date() }));  // scope just changed
  expect(await state()).toBe('running');               // grace re-anchored, not reaped
});

t('flag off: inert regardless of debt age', async () => {
  await reset(24 * 21);
  await reapNegativeBalances(FLAGS({ enforced: false }));
  expect(await state()).toBe('running');
});
