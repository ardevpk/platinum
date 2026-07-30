// Multi-host data-layer test track — (4) scheduler PLACEMENT + per-host CEILING.
//
// The candidate gate in tryAllocateOnAnyHost (scheduler.ts:96-122) is the single
// thing standing between "place a sandbox" and "overcommit a host / ship a box to
// a dead host / herd every spawn onto one box". This test pins it two ways, the
// same belt-and-suspenders shape as scheduler.region.test.ts:
//   (1) SOURCE guard — the real predicate must keep every load-bearing exclusion
//       (catches a silent removal; runs everywhere, no DB).
//   (2) BEHAVIORAL — replicate the EXACT candidate WHERE + locality ORDER BY
//       against a throwaway table of synthetic hosts and assert which are
//       placeable + the ordering. DB-gated (runs on the CP / CI). Creates only a
//       `_pt_sched_place_<pid>` temp table — never touches the live `hosts` row.
//
// Run: `bun test src/scheduler.placement.test.ts`
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, intPg } from './test/integration';
import { cfgNumber, effectiveConfig, K } from './config';

const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');

// ── (1) SOURCE GUARDS ────────────────────────────────────────────────────────
// If any clause below is renamed/removed, the behavioral replica drifts from the
// real scheduler and silently stops testing reality — so fail loudly here first.
test('scheduler candidate gate keeps every load-bearing exclusion', () => {
  const need: [RegExp, string][] = [
    [/state = 'ready'/, 'only place on ready hosts'],
    [/\(ram_total_mb \* \$\{ramAllocRatio\(\)\}(::float8)? - ram_allocated_mb\)\s*>=/, 'RAM reserve via ram_alloc_ratio (new placement only)'],
    [/\(disk_total_gb - disk_allocated_gb\)\s*>=/, 'strict free-disk gate'],
    [/extract\(epoch from now\(\) - last_heartbeat\) < 30/, 'fresh-heartbeat (30s) gate'],
    [/COALESCE\(\(metadata->>'cpu_used_pct'\)::float, 100\)\s*</, 'fail-CLOSED cpu_used_pct saturation gate'],
    [/COALESCE\(proxy_reachable, true\)/, 'reachability gate'],
    [/cpu_total \* \$\{cpuAllocRatio\(\)\} - cpu_allocated/, 'CPU overcommit via cpu_alloc_ratio'],
    [/AND \$\{diskOverProvisionGate\(\)\}/, 'thin-provision over-provision guard (ENOSPC fix)'],
    [/\$\{hosts\.secretPolicyV\}\s*>=\s*\$\{minSecretPolicyV\}/, 'minimum secrets datapath version'],
  ];
  for (const [re, why] of need) expect(re.test(SRC), `scheduler.ts must keep: ${why}`).toBe(true);
});

// Config defaults the real query reads: overcommit.cpu_alloc_ratio=1.0 (RAM/disk
// strict), overcommit.host_cpu_refuse_pct=85. Mirror as literals so the replica
// matches production placement exactly.
const RATIO = 1.0, REFUSE = 85;
// Mirrors the overcommit.ram_alloc_ratio default in config.ts: the RAM reserve
// applied to NEW placement only.
const RAM_RATIO = 0.8;
const REQ = { cpu: 2, ramMb: 6144, diskGb: 10 };   // a typical kortix box

const COLS = 'id,state,region,family,cpu_total,cpu_allocated,ram_total_mb,ram_allocated_mb,disk_total_gb,disk_allocated_gb,gpu_total,gpu_allocated,last_heartbeat,proxy_reachable,metadata';

async function withTable(fn: (db: ReturnType<typeof drizzle>, pg: postgres.Sql, T: string, id: ReturnType<typeof sql.identifier>) => Promise<void>) {
  const pg = intPg(2);
  const db = drizzle(pg);
  const T = `_pt_sched_place_${process.pid}_${Math.floor(performance.now())}`;
  const id = sql.identifier(T);
  try {
    await pg.unsafe(`CREATE TABLE ${T} (
      id text, state text, region text, family text,
      cpu_total int, cpu_allocated int, ram_total_mb int, ram_allocated_mb int,
      disk_total_gb int, disk_allocated_gb int, gpu_total int, gpu_allocated int,
      last_heartbeat timestamptz, proxy_reachable boolean, metadata jsonb,
      -- NOT NULL DEFAULT 0 in the real schema; defaulted here so the existing
      -- rows in every other case behave like a host that predates the datapath.
      secret_policy_v int DEFAULT 0)`);
    await fn(db, pg, T, id);
  } finally {
    await pg.unsafe(`DROP TABLE IF EXISTS ${T}`).catch(() => {});
    await pg.end();
  }
}

// EXACT candidate WHERE from scheduler.ts:98-122 (datacenters=['nl-ams'], no
// exclude/family/snapshot prefs) against the throwaway table.
function placeable(id: ReturnType<typeof sql.identifier>, dcs: string[], minSecretPolicyV = 0) {
  return sql`
    SELECT id FROM ${id}
    WHERE state = 'ready'
      AND (cpu_total * ${RATIO} - cpu_allocated) >= ${REQ.cpu}
      AND (ram_total_mb * ${RAM_RATIO}::float8 - ram_allocated_mb) >= ${REQ.ramMb}
      AND (disk_total_gb - disk_allocated_gb) >= ${REQ.diskGb}
      AND (gpu_total - gpu_allocated) >= 0
      AND region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])
      AND extract(epoch from now() - last_heartbeat) < 30
      AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${REFUSE}
      AND COALESCE(proxy_reachable, true)
      AND secret_policy_v >= ${minSecretPolicyV}
    ORDER BY id`;
}

dbTest('only a ready+capable+fresh+unsaturated+reachable in-region host is placeable', async () => {
  await withTable(async (db, _pg, _T, id) => {
    const base = { state: 'ready', region: 'nl-ams', family: '', cpu_total: 240, cpu_allocated: 0,
      ram_total_mb: 386303, ram_allocated_mb: 0, disk_total_gb: 5935, disk_allocated_gb: 0,
      gpu_total: 0, gpu_allocated: 0, hb: 'now()', reach: true, meta: '{"cpu_used_pct":5}' } as const;
    // one fully-placeable baseline + one host per exclusion reason (each fails
    // for EXACTLY one gate, so the expected survivor is unambiguous).
    const rows = [
      { ...base, id: 'ok' },
      { ...base, id: 'ram_full', ram_allocated_mb: 386303 - 4096 },     // free 4 GB < 6 GB req  → RAM ceiling
      // 20 GB RAW free, but allocatable is 386303*0.8 = 309042 and allocated is
      // 366303 → over the reserve line, so no NEW placement lands here.
      { ...base, id: 'ram_reserve', ram_allocated_mb: 386303 - 20000 },
      { ...base, id: 'disk_full', disk_allocated_gb: 5935 - 5 },        // free 5 GB < 10 GB req → strict disk
      { ...base, id: 'cpu_over', cpu_allocated: 239 },                  // 240*1 - 239 = 1 < 2   → CPU (ratio=1)
      { ...base, id: 'cpu_sat', meta: '{"cpu_used_pct":90}' },          // 90 >= 85              → saturation
      { ...base, id: 'cpu_missing', meta: '{}' },                       // NULL→100 >= 85        → fail-CLOSED
      { ...base, id: 'unreachable', reach: false },                     //                       → reachability
      { ...base, id: 'draining', state: 'draining' },                   //                       → not ready
      { ...base, id: 'stale', hb: "now() - interval '60 seconds'" },    // 60s > 30s             → stale heartbeat
      { ...base, id: 'wrong_region', region: 'fr-par' },               // not in [nl-ams]       → region
    ];
    for (const r of rows) {
      await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}) VALUES (
        ${r.id},${r.state},${r.region},${r.family},${r.cpu_total},${r.cpu_allocated},${r.ram_total_mb},${r.ram_allocated_mb},
        ${r.disk_total_gb},${r.disk_allocated_gb},${r.gpu_total},${r.gpu_allocated},${sql.raw(r.hb)},${r.reach},${r.meta}::jsonb)`);
    }
    const got = (await db.execute(placeable(id, ['nl-ams']))) as any[];
    expect(got.map((x) => x.id)).toEqual(['ok']);   // every other host excluded for exactly one gate
  });
});

dbTest('template-locality outranks an equally-idle host (deterministic boost beats the random lottery)', async () => {
  await withTable(async (db, _pg, _T, id) => {
    const TPL = 'org_x__kortix-default-abc';
    // two equally-idle, equally-free, both-placeable hosts; only `local` carries
    // the rootfs (templatePresence hasRootfs=true). The locality CASE (DESC) must
    // rank it first on EVERY draw despite the random() term in the weight.
    const common = "'ready','nl-ams','',240,0,386303,0,5935,0,0,0, now(), true";
    await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}) VALUES
      ('local', ${sql.raw(common)}, ${JSON.stringify({ cpu_used_pct: 5, templatePresence: { templates: [{ name: TPL, hasRootfs: true }] } })}::jsonb),
      ('remote',${sql.raw(common)}, ${JSON.stringify({ cpu_used_pct: 5, templatePresence: { templates: [] } })}::jsonb)`);

    // EXACT locality ORDER BY from scheduler.ts:162-177.
    const order = sql`
      SELECT id FROM ${id}
      ORDER BY
        (CASE WHEN EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(metadata->'templatePresence'->'templates', '[]'::jsonb)) p
            WHERE p->>'name' = ${TPL} AND (p->>'hasRootfs')::boolean = true
        ) THEN 1 ELSE 0 END) DESC,
        ( power(GREATEST(100.0 - COALESCE((metadata->>'cpu_used_pct')::float, 100), 1)::float, 2)
          * ((GREATEST(ram_total_mb - ram_allocated_mb, 1)::float * 100.0) / GREATEST(ram_total_mb, 1)::float)
          * random() ) DESC
      LIMIT 1`;
    for (let i = 0; i < 25; i++) {
      const top = (await db.execute(order)) as any[];
      expect(top[0]?.id, 'host carrying the rootfs must always win the locality boost').toBe('local');
    }
  });
});

// ── OVER-PROVISION GUARD (thin-provision ENOSPC fix) ─────────────────────────
// Behavioral proof of the diskOverProvisionGate projection against real Postgres.
// The production gate correlates a count(*) over `sandboxes` to the candidate
// host; here we bind that count to a synthetic `live` column on the throwaway
// table so we exercise the SAME arithmetic + fail-open semantics without a real
// sandboxes table. Formula: (live + 1) × 40 GiB ≤ 0.85 × fsTotalBytes, COALESCE
// to TRUE when fsTotalBytes is absent (NULLIF → NULL RHS).
const WORST = 40 * 1024 * 1024 * 1024;   // WORST_CASE_ROOTFS_BYTES (mirror scheduler.ts)
const FRAC = 0.85;                        // DISK_OVERCOMMIT_SAFE_FRAC (mirror scheduler.ts)
const GIB = 1024 * 1024 * 1024;

// (1) SOURCE: the constants in scheduler.ts must match what this replica asserts,
// else the behavioral test silently drifts from production.
test('over-provision guard constants match the scheduler source', () => {
  expect(SRC.includes('WORST_CASE_ROOTFS_BYTES = 40 * 1024 * 1024 * 1024')).toBe(true);
  expect(SRC.includes('DISK_OVERCOMMIT_SAFE_FRAC = 0.85')).toBe(true);
});

dbTest('over-provision guard refuses a committed host, passes one with room, fails open on missing disk metric', async () => {
  const pg = intPg(2);
  const db = drizzle(pg);
  const T = `_pt_sched_ovp_${process.pid}_${Math.floor(performance.now())}`;
  const id = sql.identifier(T);
  // fsTotal 6.8 TB (the prod host .121 disk). At 40 GiB worst-case per box and
  // 0.85 headroom, the ceiling is floor(0.85 * 6800 / 40) ~= 144 committed boxes.
  const fsTotal = Math.round(6800 * GIB);
  // Replica of diskOverProvisionGate: (live + 1) worst-case rootfs vs safe disk.
  const guard = sql`
    COALESCE(
      ((live + 1) * ${WORST}::float) <= ${FRAC} * NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0),
      true)`;
  try {
    await pg.unsafe(`CREATE TABLE ${T} (id text, live int, metadata jsonb)`);
    const withDisk = JSON.stringify({ diskUsage: { fsTotalBytes: fsTotal } });
    await db.execute(sql`INSERT INTO ${id} (id, live, metadata) VALUES
      ('room',        10,  ${withDisk}::jsonb),
      ('at_ceiling',  143, ${withDisk}::jsonb),
      ('overcommit',  200, ${withDisk}::jsonb),
      ('no_metric',   500, '{}'::jsonb)`);
    // room:       11*40 GiB = 440 GiB  << 5780 GiB safe -> PASS
    // at_ceiling: 144*40 GiB = 5760 GiB < 5780 GiB       -> PASS (just under)
    // overcommit: 201*40 GiB = 8040 GiB > 5780 GiB       -> REFUSE
    // no_metric:  huge count but NO fsTotalBytes         -> FAIL-OPEN (pass)
    const got = (await db.execute(sql`SELECT id FROM ${id} WHERE ${guard} ORDER BY id`)) as any[];
    const pass = got.map((x) => x.id).sort();
    // The over-committed host is the ONLY one refused; the metadata-gap host is
    // NOT refused (a missing metric must never exclude a host from the fleet).
    expect(pass).toEqual(['at_ceiling', 'no_metric', 'room']);
    expect(pass).not.toContain('overcommit');
  } finally {
    await pg.unsafe(`DROP TABLE IF EXISTS ${T}`).catch(() => {});
    await pg.end();
  }
});

// The reserve is only as good as its config plumbing: no DB row must yield the
// code default, and the registry bounds must keep an operator from setting a
// value that would either disable the reserve silently or starve the fleet.
test('overcommit.ram_alloc_ratio defaults to the replica literal and stays bounded', () => {
  expect(cfgNumber(K.RAM_ALLOC_RATIO)).toBe(RAM_RATIO);   // defs-map fallback, no DB row
  const def = effectiveConfig().find((d) => d.key === K.RAM_ALLOC_RATIO)!;
  expect(def.source).toBe('default');
  expect([def.min, def.max]).toEqual([0.5, 1.0]);         // 2.0 / 0 are rejected by isValid
});

// ── secrets datapath floor ───────────────────────────────────────────────────
//
// The source guard above only proves the clause is PRESENT. This proves it
// selects: a sandbox carrying a live org-secret binding must never be placed on
// a host that cannot substitute the credential.
//
// That host is not otherwise distinguishable. It is ready, fresh, idle,
// reachable, in-region and has capacity — every other gate admits it. It fails
// on one thing: its agent predates the secrets datapath (or was rolled back, or
// came up without anti-spoof enforcing), so it advertises secret_policy_v = 0.
// Placed there, it would apply the derived transform rule verbatim and put the
// literal `pt_secret_…` placeholder on the tenant's real outbound request.
dbTest('a host that cannot carry secrets is excluded ONLY when the sandbox needs one', async () => {
  await withTable(async (db, _pg, _T, id) => {
    const common = "'ready','nl-ams','',240,0,386303,0,5935,0,0,0, now(), true, '{\"cpu_used_pct\":5}'::jsonb";
    await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}, secret_policy_v) VALUES
      ('capable',   ${sql.raw(common)}, 1),
      ('incapable', ${sql.raw(common)}, 0)`);

    // No binding on the sandbox → floor 0 → BOTH hosts stay placeable. The gate
    // must not quietly shrink the pool for the sandboxes that carry no secret,
    // which is nearly all of them.
    const none = (await db.execute(placeable(id, ['nl-ams'], 0))) as any[];
    expect(none.map((x) => x.id)).toEqual(['capable', 'incapable']);

    // A live binding → floor 1 → only the capable host survives.
    const needs = (await db.execute(placeable(id, ['nl-ams'], 1))) as any[];
    expect(needs.map((x) => x.id)).toEqual(['capable']);
  });
});

dbTest('a credential-bearing sandbox is placed NOWHERE rather than on an incapable host', async () => {
  await withTable(async (db, _pg, _T, id) => {
    // The whole fleet is un-upgraded. Refusing to place is the required outcome:
    // booting it somewhere it cannot be armed is how the placeholder reaches the
    // wire. "No capacity" is the correct, safe answer here.
    const common = "'ready','nl-ams','',240,0,386303,0,5935,0,0,0, now(), true, '{\"cpu_used_pct\":5}'::jsonb";
    await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}, secret_policy_v) VALUES
      ('old_a', ${sql.raw(common)}, 0),
      ('old_b', ${sql.raw(common)}, 0)`);

    expect(((await db.execute(placeable(id, ['nl-ams'], 1))) as any[]).length).toBe(0);
    // …and the same fleet still takes every ordinary sandbox.
    expect(((await db.execute(placeable(id, ['nl-ams'], 0))) as any[]).length).toBe(2);
  });
});

// The floor is enforced on the ALLOCATING statement too, not just the candidate
// SELECT. A gate on the read alone loses the race it exists to prevent: two
// concurrent placements can both read a capable host, and the UPDATE is what
// actually commits a sandbox to it. scheduler.ts must carry the clause in every
// place it names a host — the candidate CTE, the allocate UPDATE, scheduleOnHost
// and reserveCapacity — so a rolled-back host cannot be claimed by any route.
test('the secrets floor is on every host-selecting statement, not just the candidate read', () => {
  const occurrences = SRC.match(/\$\{hosts\.secretPolicyV\}\s*>=\s*\$\{minSecretPolicyV\}/g) ?? [];
  expect(occurrences.length).toBeGreaterThanOrEqual(4);
});
