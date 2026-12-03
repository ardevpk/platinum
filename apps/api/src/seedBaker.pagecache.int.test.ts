// A browser snapshot baked by a host agent that predates keepPageCache has its
// page cache dropped, and presence is by name, so nothing re-baked it after the
// hosts rolled. A host that advertises templatePageCacheV marks what it bakes with
// the cache kept; the seed baker drops a browser snapshot such a host reports
// without the mark, once, so the maintain loop bakes it again (rebakeForPageCache).
// Driven against real Postgres: the host row as the heartbeat stores it, the
// inventory read the maintain loop makes, and the host command it enqueues.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { hostSnapshotsFrom, rebakeForPageCache, statefulCfgFor } from './seedBaker';
import { BROWSER_TEMPLATE, HEADFUL_TEMPLATE } from './browsers/image';

let pg: ReturnType<typeof postgres> | null = null;
const CAPABLE = 'host_pagecache_capable_int';
const OLD = 'host_pagecache_old_int';

const cfg = (id: string, name: string, orgId: string | null = null) => statefulCfgFor({
  id, name, orgId, defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10,
  captureCondition: { cmd: 'test -f /run/pt-browser/warm', timeoutSec: 300 },
});
const browser = cfg('tpl_pcint_browser', BROWSER_TEMPLATE);
const marked = cfg('tpl_pcint_marked', BROWSER_TEMPLATE);
const other = cfg('tpl_pcint_other', 'pt-base');
const headful = cfg('tpl_pcint_headful', HEADFUL_TEMPLATE);

async function host(id: string, metadata: Record<string, unknown>) {
  await pg!`DELETE FROM host_commands WHERE host_id = ${id}`;
  await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               last_heartbeat, created_at, metadata)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.77', 'ready', 8, 16384, 500, now(), now(), ${pg!.json(metadata as any)})`;
}

/** The inventory exactly as maintainOnce reads it. */
async function inventory(id: string) {
  const [r] = await pg!`SELECT COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps,
                               metadata->'templatePageCacheV' AS page_cache_v
                          FROM hosts WHERE id = ${id}`;
  return hostSnapshotsFrom(r.snaps, r.page_cache_v);
}

const drops = async (id: string) => (await pg!`
  SELECT payload->>'name' AS name, payload->>'reason' AS reason FROM host_commands
   WHERE host_id = ${id} AND op = 'template.drop_snapshot' ORDER BY created_at`) as any[];

const snapshots = async (id: string) =>
  ((await pg!`SELECT metadata->'snapshotTemplates' AS s FROM hosts WHERE id = ${id}`)[0].s as any[]);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await host(CAPABLE, {
    templatePageCacheV: 1,
    cordoned: false,
    snapshotTemplates: [
      { name: browser.snapshotName },
      { name: marked.snapshotName, pageCacheKept: true },
      { name: other.snapshotName },
      { name: headful.snapshotName },
    ],
  });
  await host(OLD, { snapshotTemplates: [{ name: browser.snapshotName }] });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of [CAPABLE, OLD]) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`.catch(() => {});
    await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  }
  await pg.end();
});

describe('rebakeForPageCache', () => {
  dbTest('a browser snapshot without the mark on a capable host is dropped there, once, and leaves the inventory', async () => {
    const inv = await inventory(CAPABLE);
    expect(inv.pageCacheV).toBe(1);
    expect(await rebakeForPageCache(CAPABLE, browser, inv)).toBe(true);
    expect(await drops(CAPABLE)).toEqual([{ name: browser.snapshotName, reason: 'page_cache' }]);
    // Spawns stop restoring it now; the rest of the inventory is untouched.
    expect((await snapshots(CAPABLE)).map((s) => s.name)).toEqual([marked.snapshotName, other.snapshotName, headful.snapshotName]);
    expect(inv.names.has(browser.snapshotName)).toBe(false);

    // A beat scanned before the drop puts the unmarked entry back: still one drop.
    await pg!`UPDATE hosts SET metadata = jsonb_set(metadata, '{snapshotTemplates}',
                metadata->'snapshotTemplates' || ${pg!.json([{ name: browser.snapshotName }] as any)}::jsonb)
               WHERE id = ${CAPABLE}`;
    expect(await rebakeForPageCache(CAPABLE, browser, await inventory(CAPABLE))).toBe(false);
    expect((await drops(CAPABLE)).length).toBe(1);
  });

  dbTest('a drop for its page cache already in host_commands (an earlier control plane) ends it', async () => {
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
              VALUES (${`cmd_pcint_${Date.now()}`}, ${CAPABLE}, 'template.drop_snapshot',
                      ${pg!.json({ name: headful.snapshotName, reason: 'page_cache' })}, 'done', now())`;
    const before = (await drops(CAPABLE)).length;
    expect(await rebakeForPageCache(CAPABLE, headful, await inventory(CAPABLE))).toBe(false);
    expect((await drops(CAPABLE)).length).toBe(before);
    expect((await snapshots(CAPABLE)).map((s) => s.name)).toContain(headful.snapshotName);
  });

  dbTest('a marked browser snapshot, a non-browser one, an org template and a host without the capability are left alone', async () => {
    const before = (await drops(CAPABLE)).length;
    const inv = await inventory(CAPABLE);
    expect(await rebakeForPageCache(CAPABLE, marked, inv)).toBe(false);
    expect(await rebakeForPageCache(CAPABLE, other, inv)).toBe(false);
    const orgOwned = cfg('tpl_pcint_other', BROWSER_TEMPLATE, 'org_tenant'); // same snapshot name as `other`
    expect(await rebakeForPageCache(CAPABLE, orgOwned, inv)).toBe(false);
    expect((await drops(CAPABLE)).length).toBe(before);
    expect(await rebakeForPageCache(OLD, browser, await inventory(OLD))).toBe(false);
    expect(await drops(OLD)).toEqual([]);
    expect((await snapshots(OLD)).map((s) => s.name)).toEqual([browser.snapshotName]);
  });
});
