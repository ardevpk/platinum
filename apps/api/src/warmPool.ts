// Warm pool — keep N pre-restored sandboxes ready so user-visible cold-start is sub-50ms.
//
// Strategy v2 (post-snapshot-restore):
//   1) Per pool config, lazily build a snapshot template ONCE (cold-boot one VM,
//      snapshot it via host-agent's `template.snapshot` op, kill the source).
//   2) Refill the pool by queueing `sandbox.restore_clone` instead of `sandbox.create`.
//      Each restore is ~50-100ms instead of ~1100ms cold boot, and CH's MAP_PRIVATE
//      mmap on the snapshot's memory-ranges file (combined with host-wide KSM) means
//      every clone of a given snapshot CoW-shares physical pages — measured ~10MB
//      resident overhead per clone vs. naive 256MB.
//
// Claim path is unchanged: atomic UPDATE transferring ownership = sub-10ms.

import { db } from "./db/client";
import { sandboxes, templates, hostCommands, hosts } from "./db/schema";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { schedule, scheduleOnHost, cpuAllocRatio } from "./scheduler";
import { cfgNumber, K } from "./config";

// Effective idle-spare target for a pool: cfg.size × warmpool.spare_multiplier.
// Default multiplier 0 → no running spares; spawns restore-clone on-demand from
// the (still-built) snapshot template. The snapshot build is NOT gated on this.
const effectiveSpareTarget = (cfg: PoolConfig): number =>
  Math.floor(cfg.size * cfgNumber(K.WARMPOOL_SPARE_MULT));
import { resolveRegionToDatacenters } from "./regions";
import { enqueueHostCommand } from "./hostCommandPolicy";

export const POOL_ORG_ID = "org_pool_warm_internal";

type PoolConfig = {
  template: string;     // template name (kernel + rootfs)
  cpu: number;
  ramMb: number;
  diskGb: number;
  size: number;         // target pool size
  snapshotName: string; // file-system identifier for the snapshot template (one per cfg)
  // Optional env vars baked into the builder so the snapshot captures a VM
  // running with the right config. Kortix needs KORTIX_ENABLE_INNER_DOCKER=0
  // to skip the broken DinD path on Firecracker microVMs.
  envVars?: Record<string, string>;
  // Optional: an HTTP path inside the guest that must return 2xx before the
  // builder VM is snapshotted. Without this, the snapshot happens as soon as
  // vsock RPC is up — which is fine for pt-base but NOT for images like
  // Kortix where the user-facing service (s6 → opencode → kortix-master) needs
  // an extra ~30 s before /kortix/health flips to runtimeReady=true.
  readyHttp?:  { port: number; path: string; timeoutSec: number };
  // Optional: argv to /exec inside the guest right after warm-claim. The Bun
  // event loop in kortix-master doesn't survive Cloud Hypervisor's CoW restore
  // (TCP listener accepts the connection but the request handler is frozen);
  // bouncing the s6 service after claim gives the user a fresh process within
  // ~3-5 s instead of full cold-boot's ~60 s. Fire-and-forget; the caller does
  // not block on this.
  postClaimExec?: string[];
  // Optional: HTTP path to poll after postClaimExec to confirm the bounced
  // service is back up. Used by the create endpoint to delay returning until
  // the runtime is genuinely ready (so user code doesn't race against a
  // half-restarted service). Same shape as readyHttp.
  postClaimReady?: { port: number; path: string; timeoutSec: number };
  // Synthesized from a template with capture='stateful' (not a hardcoded pool).
  // size is 0 (no warm spares — on-demand restore_clone only); spawn-side
  // restore is gated on PT_STATEFUL_TEMPLATES (separate from ondemand_restore).
  stateful?: boolean;
  // Optional capture condition expressed as a shell command (alternative to
  // readyHttp): the builder is snapshotted once this exits 0. e.g.
  // "test -f /run/ready". Polled via /exec.
  readyCmd?: string;
  readyCmdTimeoutSec?: number;  // default 180
};

export const POOL_CONFIGS: PoolConfig[] = [
  // NOTE: no pt-base entry. The legacy one (1c/256M, "warm-base-256")
  // referenced a template generation that no longer exists; worse, a
  // POOL_CONFIGS entry OVERRIDES the template's own defaults in the create
  // path (sandboxes.ts resolves raw → pool → template), so a bare
  // {"template":"pt-base"} create inherited the stale 256M and 400'd against
  // the rebuilt template's 512M minimum (hit live 2026-06-10). Generic
  // templates need no hardcoded pool — dynamic prefix pools + stateful
  // capture cover warm paths.
  // Kortix Suna warm pool — pre-snapshot a fully-booted /kortix/health=200 VM,
  // claim a clone in ~1-2 s. The host-agent's patchSnapshotConfig rewrites the
  // CH serial backend to /dev/null on every clone so the guest's tty queue
  // never blocks (without this, Bun's main thread freezes in iterate_tty_write
  // and TCP accepts but never serves — see main.go patchSnapshotConfig).
  // With that fix in place, the snapshotted Bun resumes a working event loop
  // immediately on restore and serves /kortix/health within a second of claim.
  // 16 GB rootfs because the 4 GB pool VMs were ENOSPCing once an in-VM repo
  // clone + npm install + opencode SQLite session piled on. Pool snapshotName
  // bumps with the size so a stale 4 GB warm-kortix-8g snapshot on disk doesn't
  // get reused at the new spec (warm pool tries to mount it as a 16 GB device,
  // CH refuses — verified by lambda restart loop before the rename).
  // size: kortix warm spares are full Suna VMs (~2 real cores idle, 8 GiB) and
  // can only land on the lone haswell-fr-par host (cross-family), so a size of 6
  // consumed every core on a 12-core box and starved real resumes/active
  // sandboxes (host pegged >90%, nothing left to bring a stopped kortix back).
  // Keep a small buffer that leaves headroom; raise only as haswell host count grows.
  { template: "kortix-computer", cpu: 4, ramMb: 8192, diskGb: 16, size: 2,
    snapshotName: "warm-kortix-16g",
    envVars:   { KORTIX_ENABLE_INNER_DOCKER: "0", PUID: "911", PGID: "911", TZ: "UTC" },
    readyHttp: { port: 8000, path: "/kortix/health", timeoutSec: 180 } },
];

// Dynamically-pooled template FAMILIES — no hardcoded content-addressed hash.
// Each maintain tick resolves the CURRENT ready template whose name starts with
// `prefix` (latest by created_at) and pools it; the resolved config is cached so
// the sync claim path (poolConfigForTemplate) matches it. When the runtime image
// rebuilds (new hash → new name), the resolver picks up the new one automatically
// and snapshotName follows (warm-<name>), so there is nothing to bump by hand.
type DynamicPool = Omit<PoolConfig, "template" | "snapshotName"> & { prefix: string };
const DYNAMIC_POOLS: DynamicPool[] = [
  // Kortix-provider default runtime: its pt-agent daemon boots generic on
  // KORTIX_WARM_POOL=1 and adopts the claimant's session on claim (polls the
  // staged session-env, no signal dependency). cpu/ram/disk MUST equal the
  // template defaults (2/4096/20) or tryClaim never matches.
  // size 3: keep a few opencode-ready spares so back-to-back project creates
  // each get an instant warm claim (~0.3s) instead of depleting to 1 and
  // cold-booting the 2nd. Spares only count as claimable once warmReady (see
  // promoteReadySpares + tryClaim), so the buffer is "ready spares", not "VMs".
  { prefix: "kortix-default-", cpu: 2, ramMb: 4096, diskGb: 20, size: 3,
    envVars:   { KORTIX_WARM_POOL: "1" },
    readyHttp: { port: 4096, path: "/", timeoutSec: 180 } },
];
const dynamicResolved = new Map<string, PoolConfig>(); // prefix → resolved cfg

async function refreshDynamicPools(): Promise<void> {
  for (const d of DYNAMIC_POOLS) {
    const rows = await db.execute(sql`
      SELECT name FROM ${templates}
       WHERE name LIKE ${d.prefix + "%"} AND state = 'ready'
       ORDER BY created_at DESC LIMIT 1`);
    const name = (rows as any[])[0]?.name as string | undefined;
    if (name) {
      const { prefix, ...rest } = d;
      dynamicResolved.set(d.prefix, { ...rest, template: name, snapshotName: `warm-${name}` });
    } else {
      dynamicResolved.delete(d.prefix);
    }
  }
}

function effectivePoolConfigs(): PoolConfig[] {
  // statefulResolved rides the same maintain loop: their snapshot gets built
  // on EVERY ready host (size=0 → the refill/provision steps no-op), so a
  // capture='stateful' spawn lands via=restore regardless of which host the
  // scheduler picks. Without this only the host the admin capture ran on had
  // the snapshot — measured live as 3/6 spawns silently falling back to
  // cold-boot (14-18s instead of ~2s).
  return [...POOL_CONFIGS, ...dynamicResolved.values(), ...statefulResolved.values()];
}

// ── Stateful-capture templates (experimental, opt-in) ─────────────────────
// A template with capture='stateful' is a size-0 on-demand-restore pool: its
// warm snapshot is built (boot → captureCondition → template.snapshot) and
// spawns restore_clone it. Resolved here so poolConfigForTemplate + the spawn
// path treat it like any other snapshot template. Separate map from the
// production pools so a bug here can't disturb the kortix warm pool.
const statefulResolved = new Map<string, PoolConfig>(); // template name → cfg
// Consecutive aborted stateful captures per snapshot — 3 strikes marks the
// template failed so a doomed capture condition can't churn builders forever.
const captureAborts = new Map<string, number>();

function statefulCfgFor(tpl: { id: string; name: string; defaultCpu: number; defaultRamMb: number; defaultDiskGb: number; captureCondition: any; captureEnv?: any }): PoolConfig {
  const cc = tpl.captureCondition ?? {};
  return {
    template: tpl.name,
    cpu: tpl.defaultCpu, ramMb: tpl.defaultRamMb, diskGb: tpl.defaultDiskGb,
    size: 0,
    snapshotName: `stateful-${tpl.id}`,
    stateful: true,
    readyHttp: cc.http ? { port: cc.http.port, path: cc.http.path, timeoutSec: cc.http.timeoutSec ?? 180 } : undefined,
    readyCmd: cc.cmd,
    readyCmdTimeoutSec: cc.timeoutSec,
    // Capture-time builder env: bakes per-project state (repo, tokens) into
    // the warm snapshot so forks start with it already present.
    envVars: (tpl.captureEnv ?? undefined) as Record<string, string> | undefined,
  };
}

export async function refreshStatefulTemplates(): Promise<void> {
  const rows = await db.select().from(templates)
    .where(and(eq(templates.capture, 'stateful'), eq(templates.state, 'ready')));
  statefulResolved.clear();
  for (const t of rows) statefulResolved.set(t.name, statefulCfgFor(t as any));
}

// invalidateStatefulSnapshot — a capture='stateful' template was REBUILT, so
// its warm snapshot (reflinked OLD rootfs + OLD memory image) is stale on
// every host that holds it. Drop it fleet-wide (template.drop_snapshot →
// host removes the snapshot dir; the heartbeat's snapshotTemplates scan stops
// reporting it, so spawns cold-boot the NEW rootfs until the re-capture
// lands), clear the maintain loop's built-cache so it rebuilds, and kick a
// fresh capture immediately.
export async function invalidateStatefulSnapshot(tplId: string): Promise<void> {
  const [tpl] = await db.select().from(templates).where(eq(templates.id, tplId)).limit(1);
  if (!tpl || tpl.capture !== 'stateful') return;
  const snapshotName = `stateful-${tplId}`;
  const readyHosts = await db.execute(sql`SELECT id FROM ${hosts} WHERE state = 'ready'`);
  for (const h of readyHosts as any[]) {
    snapshotsBuiltPerHost.delete(`${h.id}|${snapshotName}`);
    lastBuildFailure.delete(`${h.id}|${snapshotName}`);
    buildFailCount.delete(`${h.id}|${snapshotName}`);
    await enqueueHostCommand({
      hostId: h.id, sandboxId: null,
      op: 'template.drop_snapshot',
      payload: { name: snapshotName },
    });
  }
  console.log(`[stateful] ${tplId} rebuilt — dropped stale snapshot '${snapshotName}' on ${(readyHosts as any[]).length} host(s), re-capturing`);
  void captureStatefulTemplate(tplId).catch((e: any) =>
    console.warn(`[stateful] re-capture after rebuild ${tplId}: ${e?.message ?? e}`));
}

// Trigger a warm-capture for a capture='stateful' template (boot → condition →
// template.snapshot) on a host. Idempotent per host; cold-boot fallback covers
// any failure on the spawn side. Used by the admin capture endpoint.
export async function captureStatefulTemplate(tplId: string, targetHostId?: string): Promise<boolean> {
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.id, tplId), eq(templates.state, 'ready'))).limit(1);
  if (!tpl || tpl.capture !== 'stateful') return false;
  const cfg = statefulCfgFor(tpl as any);
  statefulResolved.set(tpl.name, cfg); // make spawn-side resolution immediate
  return await buildSnapshotTemplate(cfg, targetHostId);
}

export function poolConfigForTemplate(name: string): PoolConfig | undefined {
  return POOL_CONFIGS.find(c => c.template === name)
      ?? [...dynamicResolved.values()].find(c => c.template === name)
      ?? statefulResolved.get(name);
}

let started = false;

// Per-host cache of which snapshot templates exist on each host's disk. Snapshot
// templates are NOT replicated across hosts (no shared storage today), so a
// freshly-onboarded host has none of them — restore_clone there 500s with
// "snapshot-template missing" until we build one for that host.
// Key: `${hostId}|${snapshotName}`. Reset on CP restart (next maintain cycle
// re-checks; the per-host buildSnapshotTemplate is idempotent on the host-agent
// side — the host writes meta.json + memory-ranges atomically, and an existing
// dir is overwritten if re-built).
const snapshotsBuiltPerHost = new Map<string, boolean>();

// In-flight builder IDs the current CP process is actively managing. Lives
// for the duration of buildSnapshotTemplate (add at start, delete in finally).
// reconcileSnapshotBuilderRows reads this and skips IDs that are in here so
// the brief gap between a build's two cmds (create done → snapshot enqueue)
// doesn't get reaped as orphan. If the CP dies the set evaporates with the
// process and the next CP's reconciler can safely sweep what remained.
export const inflightBuilders = new Set<string>();

// Per-(host,snapshotName) last-failure timestamp + consecutive-failure count.
// After each failed build, back off [10s, 30s, 2m, 5m] then 5m forever — fast
// retry on transient blips, slow retry on persistent breakage. Flat 5-min
// cooldown left the pool empty for too long after any first failure (verified
// during the May 21 pt-base virtio-fs rollback; pool stayed at 1/25 for
// the full 5-min window despite the underlying issue clearing in ~30 s).
const lastBuildFailure = new Map<string, number>();
const buildFailCount   = new Map<string, number>();
const BUILD_BACKOFFS_MS = [10_000, 30_000, 120_000, 300_000];

export async function ensurePoolOrg(): Promise<void> {
  // Warm-pool sandboxes have org_id = POOL_ORG_ID so the user-facing lists
  // never show them. The row needs to exist in bauth_organization (where the
  // sandboxes.org_id FK now points) for the INSERT to satisfy the constraint.
  // Slug is unused for this internal row but needs to be unique — derive from id.
  await db.execute(sql`
    INSERT INTO bauth_organization (id, name, slug)
    VALUES (${POOL_ORG_ID}, ${'(warm-pool internal)'}, ${'warm-pool-internal'})
    ON CONFLICT (id) DO NOTHING`);
}

export async function tryClaim(
  orgId: string, templateId: string, cpu: number, ramMb: number, diskGb: number,
  region?: string | null,
  tx?: any,
): Promise<{ id: string; hostId: string; internalIp: string | null; state: string; region: string | null } | null> {
  // Region pin: when the caller asks for region X, only claim VMs whose host
  // is in X. Empty/undefined → any region (back-compat).
  // Callers pass a PUBLIC region (e.g. "eu-west"); hosts.region stores DC codes
  // (e.g. "fr-par"). Resolve public→DCs like schedule() does — a raw
  // `h.region = "eu-west"` never matched a "fr-par" host, so every claim for a
  // region-pinned template silently missed the pool and cold-booted. null = anywhere.
  const dcs = resolveRegionToDatacenters(region && region.length ? region : null);
  const dbOrTx = tx ?? db;
  const rows = await dbOrTx.execute(sql`
    WITH claim AS (
      SELECT s.id, h.region AS host_region FROM ${sandboxes} s
      -- Only pool sandboxes whose host is currently 'ready' are claimable. A
      -- draining/quarantined/lost host shouldn't hand its pool out — that'd
      -- defeat the whole point of operator state changes.
      JOIN ${hosts} h ON h.id = s.host_id
       WHERE s.metadata->>'pool' = 'true'
         -- Exclude template-builder VMs. Builders also carry pool=true (so
         -- /stop /pause etc reject them), but they're temporary: the warm
         -- pool snapshots and then deletes them. Claiming one mid-build
         -- hands the user a sandbox that's about to vanish under their
         -- feet — observed in vivo when the cp restarted with empty
         -- snapshot templates and the very next user spawn raced the
         -- kortix-8g builder.
         AND COALESCE(s.metadata->>'snapshotBuilder','') <> 'true'
         AND s.org_id = ${POOL_ORG_ID}
         -- Match by template NAME, not id. Pool config (POOL_CONFIGS) keys on
         -- name and a single image (e.g. "kortix-computer") often has many
         -- template_id versions over time as rebuilds happen — they're all
         -- functionally equivalent, so a v1 pool VM is a fine claim for a v2
         -- request. Without this, callers pinning the latest template_id
         -- always cold-boot while the pool sits full of older-id VMs.
         AND s.template_id IN (
           SELECT id FROM ${templates}
            WHERE name = (SELECT name FROM ${templates} WHERE id = ${templateId})
         )
         AND s.cpu = ${cpu}
         AND s.ram_mb = ${ramMb}
         AND s.disk_gb = ${diskGb}
         AND s.state = 'running'
         -- Only hand out a spare whose in-guest runtime is actually READY.
         -- A restored clone reaches state='running' the moment its VM boots —
         -- but for Kortix the user-facing service (opencode) needs a few more
         -- seconds to bind its port. Claiming in that window handed the FE a
         -- sandbox whose /session 503'd ("sandbox runtime not ready") until
         -- opencode came up. maintainOnce() flips metadata.warmReady=true only
         -- after probing the guest's readyHttp endpoint, so a claimable spare
         -- is a fully-ready spare. (Pools without a readyHttp gate are marked
         -- warmReady as soon as they're running — same as the old behavior.)
         AND COALESCE(s.metadata->>'warmReady','false') = 'true'
         AND s.deleted_at IS NULL
         AND h.state = 'ready'
         AND ${dcs ? sql`h.region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
       -- random() so a burst of N concurrent /sandboxes calls naturally
       -- spreads across all hosts whose pool has eligible VMs, instead of
       -- draining the host with the oldest entries first (10-of-10 went
       -- to one host with the previous ORDER BY created_at).
       ORDER BY random()
       LIMIT 1
       FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE ${sandboxes} s
       SET org_id = ${orgId},
           metadata = s.metadata - 'pool',
           created_at = NOW(),
           started_at = NOW(),  -- reset so reconciler grace period applies for the new owner
           region = h.region
      FROM ${hosts} h
     WHERE s.id IN (SELECT id FROM claim)
       AND h.id = s.host_id
     RETURNING s.id, s.host_id, s.internal_ip, s.state, s.region
  `);
  const row = (rows as any[])[0];
  if (!row) return null;
  return { id: row.id, hostId: row.host_id, internalIp: row.internal_ip, state: row.state, region: row.region };
}

// Wait for a host_command to reach 'done'/'failed', or timeout.
// Poll an HTTP endpoint inside the guest until 2xx or timeout. Uses /exec to
// run `curl` in the VM rather than reaching in via the edge proxy, since pool
// builders aren't exposed externally and this keeps the path independent of
// the proxy's port-routing config.
async function waitForGuestHttp(sandboxId: string, port: number, path: string, timeoutMs: number): Promise<boolean> {
  const { execInvm } = await import("./invmAgent");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await execInvm(sandboxId, ["sh", "-c",
        `curl -sk -m 3 -o /dev/null -w '%{http_code}' http://localhost:${port}${path}`], 5000);
      const code = (r.stdout ?? "").trim();
      if (/^2\d\d$/.test(code)) return true;
    } catch { /* keep polling */ }
    await Bun.sleep(2000);
  }
  return false;
}

// Poll a shell command inside the guest until it exits 0 (or timeout). Runs via
// /exec; exit 0 == "ready to snapshot". Mirrors waitForGuestHttp for capture
// conditions expressed as a command (template.captureCondition.cmd).
async function waitForGuestCmd(sandboxId: string, cmd: string, timeoutMs: number): Promise<boolean> {
  const { execInvm } = await import("./invmAgent");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await execInvm(sandboxId, ["sh", "-c", cmd], 5000);
      if (r.exit_code === 0) return true;
    } catch { /* keep polling */ }
    await Bun.sleep(2000);
  }
  return false;
}

async function waitCommand(cmdId: string, timeoutMs: number): Promise<"done" | "failed" | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row && (row.status === "done" || row.status === "failed")) return row.status;
    await Bun.sleep(50);
  }
  return "timeout";
}

async function waitState(sandboxId: string, target: "running" | "deleted", timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state, deleted_at FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return target === "deleted";
    if (target === "running" && row.state === "running") return true;
    if (target === "deleted" && (row.state === "deleted" || row.deleted_at)) return true;
    if (row.state === "failed-start") return false;
    await Bun.sleep(50);
  }
  return false;
}

// Build a snapshot template by cold-booting a builder VM on a SPECIFIC host,
// snapshotting it (lands at /var/dnah/data/snapshot-templates/<name>/ on that
// host), killing the builder. Returns true on success.
//
// Pinning to a target host is what makes multi-host warm-pool actually work
// — every host needs its own copy of the snapshot dir. The previous code
// only built once (on whichever host the scheduler picked) and other hosts
// were stuck 500'ing on restore_clone forever.
async function buildSnapshotTemplate(cfg: PoolConfig, targetHostId?: string): Promise<boolean> {
  // Multiple templates can share a name across rebuilds. Without a state
  // filter the unindexed scan can return a `deprecated` row first → silent
  // skip of the whole snapshot build → warm pool stays empty forever.
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.name, cfg.template), eq(templates.state, "ready")))
    .orderBy(sql`created_at DESC`)
    .limit(1);
  if (!tpl) return false;
  const placement = targetHostId
    ? await scheduleOnHost(targetHostId, { cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb })
    : await schedule({ cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb });
  if (!placement) return false;

  const builderId = `sbx_${ulid()}`;
  inflightBuilders.add(builderId);
  try {
  // INSERT row + enqueue cmd in one tx so the reconciler can never observe
  // a builder row without its driving sandbox.create cmd (the causal
  // reconcileSnapshotBuilderRows sweep would otherwise reap it instantly).
  await db.transaction(async (tx) => {
    await tx.insert(sandboxes).values({
      id: builderId,
      orgId: POOL_ORG_ID,
      templateId: tpl.id,
      hostId: placement.hostId,
      state: "provisioning",
      cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
      vsockCid: placement.vsockCid,
      metadata: { pool: true, snapshotBuilder: true, snapshotName: cfg.snapshotName },
    });
    await enqueueHostCommand({
      hostId: placement.hostId,
      sandboxId: builderId,
      op: "sandbox.create",
      payload: {
        sandboxId: builderId,
        cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
        vsockCid: placement.vsockCid,
        kernelPath: tpl.kernelPath,
        rootfsPath: tpl.rootfsPath,
        volumes: [],
        envVars: cfg.envVars ?? {},
        // Chunked-template materialization. Mirror of the field set in
        // /v1/sandboxes (sandboxes.ts) — without these the host-agent's
        // CAS materializer is bypassed on the builder spawn. If the
        // target host doesn't already have the rootfs locally (which is
        // the common case the moment a third host joins the cluster),
        // startVM's pre-flight stat fails and we get a fast failed-start.
        // That's what blocked every warm-pool refill on waw-3 until the
        // template was manually copied over.
        templateId:     tpl.id,
        manifestS3Key:  tpl.manifestS3Key ?? undefined,
        totalSizeBytes: tpl.totalSizeBytes ?? undefined,
        // CH snapshot/restore can't replay the vhost-user virtio-fs handshake
        // across processes — a snapshot taken with --fs hangs on restore.
        // Builders boot without virtio-fs so restored clones come up clean.
        // Trade-off: warm-claimed VMs don't have /mnt/dnah-share. Cold-boot
        // VMs still get it.
        skipVirtiofs: true,
      },
    }, tx);
  });
  console.log(`[warm-pool] building snapshot template '${cfg.snapshotName}' via builder ${builderId} on host=${placement.hostId}`);

  // Wait for the builder to reach 'running' OR 'failed-start' — whichever
  // comes first. waitState short-circuits on failed-start (no time-based
  // wait there), so a missing-rootfs / vsock-timeout / OOM dies fast and
  // the per-host backoff kicks in. The deadline below is the WORST case
  // (cold-boot 8 GiB kortix-computer with first-time CAS materialize from
  // S3 on a slow link) — under normal conditions waitState returns much
  // sooner. PT_WARM_BUILDER_DEADLINE_S lets the operator raise it for
  // exceptionally large templates without a redeploy.
  const builderDeadlineMs = Math.max(60, parseInt(process.env.PT_WARM_BUILDER_DEADLINE_S ?? '300')) * 1000;
  const tStart = Date.now();
  if (!await waitState(builderId, "running", builderDeadlineMs)) {
    const elapsed = Date.now() - tStart;
    // Pull the actual reason (failed-start with error_message vs hit
    // deadline) so the log line points the operator at the real problem
    // — was it "template rootfs missing", "in-VM agent didn't respond",
    // or genuinely "took >5 min and we gave up"?
    const r = await db.execute(sql`
      SELECT state, error_message FROM ${sandboxes} WHERE id = ${builderId} LIMIT 1`);
    const row = (r as any[])[0];
    const reason = row?.state === 'failed-start'
      ? `failed-start: ${row.error_message ?? '(no error_message)'}`
      : `deadline ${builderDeadlineMs/1000}s exceeded (state=${row?.state ?? 'unknown'})`;
    console.warn(`[warm-pool] builder ${builderId} on host=${placement.hostId} did not reach running after ${elapsed}ms — ${reason}`);
    const { recordHostEvent } = await import('./hostEvents');
    recordHostEvent({
      hostId: placement.hostId,
      sandboxId: builderId,
      kind: 'warm_pool_fail',
      severity: 'error',
      message: `warm-pool builder for ${cfg.snapshotName} failed: ${reason}`,
      context: { snapshotName: cfg.snapshotName, elapsedMs: elapsed, deadlineMs: builderDeadlineMs },
    });
    // CRITICAL: if waitState returned false due to deadline (state still
    // 'provisioning'), the CH process is STILL ALIVE on the host eating
    // CPU. Just bailing out leaks the VM and the next maintenance tick
    // fires a fresh builder — within ~30 min a single saturated host
    // accumulates 4-8 stuck 100%-CPU CH processes (verified on waw-3
    // 2026-05-26). Enqueue sandbox.delete so host-agent kills the
    // process + frees the jaildir before we return. For 'failed-start'
    // rows the host-agent already cleaned up; the delete is a no-op
    // but harmless (idempotent at the host-agent's command processor).
    //
    // We AWAIT the delete completion — fire-and-forget left the next
    // maintain cycle racing the cleanup; if it lost, a fresh builder was
    // queued onto a host still holding the old CH process. 60 s is
    // comfortably above the host-agent's actual delete latency (~2 s on
    // hot hosts, ~10 s if jaildir teardown hits I/O contention). On
    // timeout we fall through anyway — the orphan reaper will mop up,
    // but the next maintain tick is paced by our backoff so the leak
    // stays bounded.
    try {
      const delCmd = await enqueueHostCommand({
        hostId: placement.hostId,
        sandboxId: builderId,
        op: 'sandbox.delete',
        payload: { sandboxId: builderId },
      });
      const delStatus = await waitCommand(delCmd, 60_000);
      if (delStatus !== 'done') {
        console.warn(`[warm-pool] cleanup-delete for ${builderId} did not finish (${delStatus}); orphan reaper will sweep`);
      }
    } catch (e: any) {
      console.warn(`[warm-pool] failed to enqueue cleanup-delete for ${builderId}: ${e?.message ?? e}`);
    }
    return false;
  }

  // Optional: wait for the image's user-facing health endpoint to flip 2xx
  // before snapshotting. Without this, clones from the snapshot resume in a
  // half-booted state and the user-visible runtime takes another 30+ s to
  // become ready — defeating the point of the warm pool for slow-booting
  // payloads like Kortix Suna.
  // For STATEFUL templates an unmet capture condition is fatal: the whole
  // point of the snapshot is "runtime fully ready", and every fork inherits
  // whatever state we freeze. Snapshotting a half-booted builder bakes a
  // permanently-broken seed (caught live 2026-06-10: a seed whose repo URL
  // had rotted captured 'anyway' and every fork came up without the repo).
  // Abort, clean up the builder, and let the next maintain tick retry.
  // Plain warm pools keep the old lenient behavior — a slow-but-booting
  // spare is still useful there.
  const abortCapture = async (what: string): Promise<false> => {
    console.warn(`[warm-pool] builder ${builderId} ${what} — stateful capture ABORTED (no snapshot)`);
    try {
      const delCmd = await enqueueHostCommand({
        hostId: placement.hostId, sandboxId: builderId,
        op: 'sandbox.delete', payload: { sandboxId: builderId },
      });
      await waitCommand(delCmd, 60_000);
    } catch (e: any) {
      console.warn(`[warm-pool] failed to clean up aborted builder ${builderId}: ${e?.message ?? e}`);
    }
    // A condition that can NEVER pass (e.g. the baked repo URL rotted) would
    // otherwise re-boot a doomed builder every maintain tick, forever. Three
    // consecutive aborts → mark the template failed; clients see non-ready,
    // fall back to their default template, and re-derive a fresh seed.
    const aborts = (captureAborts.get(cfg.snapshotName) ?? 0) + 1;
    captureAborts.set(cfg.snapshotName, aborts);
    if (aborts >= 3 && cfg.snapshotName.startsWith('stateful-')) {
      const tplId = cfg.snapshotName.slice('stateful-'.length);
      await db.update(templates)
        .set({ state: 'failed', buildLogs: `stateful capture aborted ${aborts}x: ${what}` })
        .where(eq(templates.id, tplId))
        .catch((e: any) => console.warn(`[warm-pool] failed to mark ${tplId} failed: ${e?.message ?? e}`));
      statefulResolved.delete(cfg.template);
      captureAborts.delete(cfg.snapshotName);
      console.warn(`[warm-pool] stateful template ${tplId} marked FAILED after ${aborts} aborted captures`);
    }
    return false;
  };
  if (cfg.readyHttp) {
    const ok = await waitForGuestHttp(builderId, cfg.readyHttp.port, cfg.readyHttp.path, cfg.readyHttp.timeoutSec * 1000);
    if (!ok) {
      if (cfg.stateful) return await abortCapture(`${cfg.readyHttp.path}:${cfg.readyHttp.port} never returned 2xx within ${cfg.readyHttp.timeoutSec}s`);
      console.warn(`[warm-pool] builder ${builderId} ${cfg.readyHttp.path}:${cfg.readyHttp.port} never returned 2xx within ${cfg.readyHttp.timeoutSec}s — snapshotting anyway`);
    }
  }
  // Capture condition expressed as a command (stateful templates): snapshot once
  // it exits 0. The command also doubles as a "warm marker" injector (it runs in
  // the builder, so any state it writes is captured in the snapshot).
  if (cfg.readyCmd) {
    const tmoSec = cfg.readyCmdTimeoutSec ?? 180;
    const ok = await waitForGuestCmd(builderId, cfg.readyCmd, tmoSec * 1000);
    if (!ok) {
      if (cfg.stateful) return await abortCapture(`capture cmd never exited 0 within ${tmoSec}s`);
      console.warn(`[warm-pool] builder ${builderId} capture cmd never exited 0 within ${tmoSec}s — snapshotting anyway`);
    }
  }

  const snapCmd = await enqueueHostCommand({
    hostId: placement.hostId,
    sandboxId: builderId,
    op: "template.snapshot",
    payload: { sandboxId: builderId, templateName: cfg.snapshotName },
  });
  // Wide ceiling: an 8 GiB kortix template.snapshot clocks 70-90 s on prod
  // NVMe (memory dump dominates). The previous 30 s was guaranteed to time
  // out — the snapshot would eventually succeed on the host, but the CP
  // treated every build as failed, leaked the builder row, and the
  // failure-backoff in maintainOnce kept us from retrying for 5 min after
  // each "failure".
  const status = await waitCommand(snapCmd, 180000);
  if (status !== "done") {
    console.warn(`[warm-pool] template.snapshot failed: ${status}`);
    return false;
  }
  console.log(`[warm-pool] snapshot template '${cfg.snapshotName}' built`);
  captureAborts.delete(cfg.snapshotName);
  // Authoritative presence update. The heartbeat's snapshotTemplates scan
  // ships on a 30s cadence, so for up to 30s after a bake the spawn gate AND
  // the scheduler's snapshot-locality preference read STALE host metadata and
  // cold-boot right past a freshly built snapshot (caught live 2026-06-11:
  // snapshot built at :18, session at :26 cold-booted on the very host that
  // had it). We KNOW the build just completed on this host — record it now;
  // the periodic scan remains the reconciler for deletions/external changes.
  await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = jsonb_set(
             COALESCE(metadata, '{}'::jsonb), '{snapshotTemplates}',
             COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)
               || jsonb_build_array(jsonb_build_object('name', ${cfg.snapshotName}::text)),
             true)
     WHERE id = ${placement.hostId}
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(
                  COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)) s
          WHERE s->>'name' = ${cfg.snapshotName}
       )
  `).catch((e: any) => console.warn(`[warm-pool] presence update for ${cfg.snapshotName}@${placement.hostId}: ${e?.message}`));
  return true;
  } finally {
    inflightBuilders.delete(builderId);
  }
}

// Provision one pool VM via restore-clone (cheap path).
//
// Hosts only get pool VMs for snapshots they've actually built. The naive
// version of this function would schedule onto whichever host won the
// scheduler lottery, then enqueue sandbox.restore_clone with the snapshot
// name — but if the chosen host hasn't yet built that snapshot, restore_clone
// fails-start with "snapshot-template warm-base-256 missing meta: ... no such
// file or directory" (caught live 2026-05-26 on waw-3 right after install).
// The maintainOnce loop normally builds snapshots before provisioning, but
// races exist (host registers between snapshot-build pass and provision pass,
// or a previous build failed and we proceed anyway).
//
// Filter the scheduler candidates to hosts whose heartbeat'd metadata says
// they hold the snapshot. If no host qualifies, skip provisioning this
// cycle — maintainOnce will retry next tick once a build lands.
async function provisionPoolVM(cfg: PoolConfig): Promise<void> {
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.name, cfg.template), eq(templates.state, "ready")))
    .orderBy(sql`created_at DESC`)
    .limit(1);
  if (!tpl) return;
  // Find a host that already has cfg.snapshotName locally. The host-agent's
  // heartbeat publishes metadata.snapshotTemplates[].name for every
  // snapshot-template dir under /var/dnah/data/snapshot-templates/. We
  // prefer those over scheduling-then-hoping.
  const candidateRow = (await db.execute(sql`
    SELECT id FROM hosts
     WHERE state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
       AND (cpu_total * ${cpuAllocRatio()} - cpu_allocated) >= ${cfg.cpu}
       AND (ram_total_mb - ram_allocated_mb) >= ${cfg.ramMb}
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(
                   COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)
                 ) s
          WHERE s->>'name' = ${cfg.snapshotName}
       )
     ORDER BY ram_total_mb - ram_allocated_mb DESC
     LIMIT 1
  `) as any[])[0];
  if (!candidateRow) {
    // No host has this snapshot yet — let buildSnapshotTemplate land first.
    return;
  }
  const placement = await scheduleOnHost(candidateRow.id, { cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb });
  if (!placement) return;

  const sbxId = `sbx_${ulid()}`;
  await db.insert(sandboxes).values({
    id: sbxId,
    orgId: POOL_ORG_ID,
    templateId: tpl.id,
    hostId: placement.hostId,
    state: "provisioning",
    cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
    vsockCid: placement.vsockCid,
    metadata: { pool: true },
  });
  await enqueueHostCommand({
    hostId: placement.hostId,
    sandboxId: sbxId,
    op: "sandbox.restore_clone",
    payload: {
      sandboxId: sbxId,
      templateName: cfg.snapshotName,
      cpu: cfg.cpu,
      ramMb: cfg.ramMb,
    },
  });
}

async function poolSize(cfg: PoolConfig): Promise<number> {
  // Same name-collision issue as buildSnapshotTemplate: rebuilds leave
  // deprecated rows alongside ready ones. Counting against a deprecated
  // template_id returns 0 → maintenance keeps trying to refill above target.
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.name, cfg.template), eq(templates.state, "ready")))
    .orderBy(sql`created_at DESC`)
    .limit(1);
  if (!tpl) return 0;
  const r = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM ${sandboxes}
     WHERE metadata->>'pool' = 'true'
       AND (metadata->>'snapshotBuilder' IS NULL OR metadata->>'snapshotBuilder' = 'false')
       AND org_id = ${POOL_ORG_ID}
       AND template_id = ${tpl.id}
       AND cpu = ${cfg.cpu}
       AND ram_mb = ${cfg.ramMb}
       AND disk_gb = ${cfg.diskGb}
       AND state IN ('provisioning', 'running')
       AND deleted_at IS NULL
  `);
  return (r as any[])[0]?.n ?? 0;
}

// Flip metadata.warmReady=true on running pool spares whose in-guest runtime is
// actually ready, so tryClaim only ever hands out a ready spare (no "sandbox
// runtime not ready" 503 on the FE's first /session). For pools with a readyHttp
// gate (e.g. kortix-default → opencode on :4096) we probe the guest; for pools
// without one, running == ready (preserves the original behavior). Probes run
// concurrently with a short timeout so a not-yet-ready spare just gets re-checked
// next tick rather than stalling maintenance.
async function promoteReadySpares(cfg: PoolConfig): Promise<void> {
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.name, cfg.template), eq(templates.state, "ready")))
    .orderBy(sql`created_at DESC`)
    .limit(1);
  if (!tpl) return;
  const rows = await db.execute(sql`
    SELECT id FROM ${sandboxes}
     WHERE org_id = ${POOL_ORG_ID}
       AND template_id = ${tpl.id}
       AND state = 'running'
       AND deleted_at IS NULL
       AND COALESCE(metadata->>'snapshotBuilder','false') = 'false'
       AND COALESCE(metadata->>'warmReady','false') <> 'true'
     LIMIT 20
  `);
  await Promise.all((rows as any[]).map(async (row) => {
    // No readyHttp gate → claimable as soon as it's running (old behavior).
    // ~2.5s budget = one quick probe; ready spares answer instantly.
    const ready = cfg.readyHttp
      ? await waitForGuestHttp(row.id, cfg.readyHttp.port, cfg.readyHttp.path, 2500).catch(() => false)
      : true;
    if (!ready) return;
    await db.execute(sql`
      UPDATE ${sandboxes}
         SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"warmReady":true}'::jsonb
       WHERE id = ${row.id}
    `);
    console.log(`[warm-pool] ${cfg.template}: spare ${row.id} runtime ready → claimable`);
  }));
}

// Reap pool spares restored from a DEPRECATED template version. The dynamic
// pool resolves the newest ready template per prefix; spares restored from an
// older version (a prior rebuild) linger forever — they carry pool=true so
// idle auto-stop skips them, and the trim only counts the current template_id.
// Across rebuilds these pile up (observed: 34 orphaned kortix-default spares
// holding ~9 vCPU on a capacity-pinned cluster). Delete any non-builder pool
// spare whose template matches a pool prefix but isn't that prefix's current
// template. Only runs when the current template resolved this tick, so a
// transient resolve failure never reaps the whole pool.
async function reapDeprecatedSpares(): Promise<void> {
  // Bail during a transient dynamic-resolution gap so we never nuke a live pool
  // whose current template just failed to resolve this tick.
  if (DYNAMIC_POOLS.some(d => !dynamicResolved.get(d.prefix))) return;
  // The template_ids any ACTIVE pool wants to keep: newest ready template for
  // each static POOL_CONFIGS name + each resolved dynamic prefix.
  const keep = new Set<string>();
  for (const cfg of effectivePoolConfigs()) {
    const [t] = await db.select().from(templates)
      .where(and(eq(templates.name, cfg.template), eq(templates.state, "ready")))
      .orderBy(sql`created_at DESC`)
      .limit(1);
    if (t) keep.add(t.id);
  }
  if (!keep.size) return; // safety: never reap if we resolved nothing
  const keepArr = [...keep];
  // Any non-builder pool spare whose template isn't wanted by an active pool is
  // orphaned — a leftover from a since-removed/rebuilt pool config (e.g. an old
  // 'pt-base' pool, or a prior kortix-default version). pool=true means idle
  // auto-stop skips it, so without this it holds capacity forever.
  const rows = await db.execute(sql`
    SELECT s.id, s.host_id FROM ${sandboxes} s
     WHERE s.org_id = ${POOL_ORG_ID}
       AND s.deleted_at IS NULL
       AND s.state IN ('provisioning', 'running')
       AND COALESCE(s.metadata->>'snapshotBuilder','false') = 'false'
       AND s.template_id NOT IN (${sql.join(keepArr.map(k => sql`${k}`), sql`, `)})
     LIMIT 200
  `);
  for (const row of (rows as any[])) {
    if (!row.host_id) continue;
    await enqueueHostCommand({
      hostId: row.host_id, sandboxId: row.id,
      op: "sandbox.delete", payload: { sandboxId: row.id },
    });
    await db.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, row.id));
  }
  if ((rows as any[]).length) console.log(`[warm-pool] reaped ${(rows as any[]).length} orphaned pool spares (no active pool wants them)`);
}

async function maintainOnce(): Promise<void> {
  // Discover ready hosts so we can ensure the snapshot template exists on
  // each one before refilling there — WITH each host's reported snapshot
  // inventory, so we can seed the in-memory built-cache from reality instead
  // of re-baking everything after every CP restart (each "re-bake" is a full
  // builder VM boot + condition wait + snapshot; a deploy used to trigger
  // hosts × templates of them, starving fresh seeds for many minutes).
  const readyHosts = await db.execute(sql`
    SELECT id, COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps
      FROM ${hosts}
     WHERE state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
  `);
  const hostIds: string[] = (readyHosts as any[]).map(r => r.id);
  if (!hostIds.length) return;
  const hostSnaps = new Map<string, Set<string>>();
  for (const r of readyHosts as any[]) {
    const arr = typeof r.snaps === 'string' ? JSON.parse(r.snaps) : (r.snaps ?? []);
    hostSnaps.set(r.id, new Set((arr as any[]).map((s) => s?.name).filter(Boolean)));
  }

  // Resolve dynamic (prefix-based) pools to their current ready template before
  // we build/refill. Failure here just leaves them unpooled this tick.
  await refreshDynamicPools().catch((e: any) => console.warn(`[warm-pool] refreshDynamicPools: ${e?.message}`));
  // Resolve capture='stateful' templates so the spawn path can restore_clone
  // them. Isolated in its own try — a failure here must never block the
  // production pool refill below.
  await refreshStatefulTemplates().catch((e: any) => console.warn(`[warm-pool] refreshStatefulTemplates: ${e?.message}`));

  // Reap spares left behind by previous template versions (capacity leak).
  await reapDeprecatedSpares().catch((e: any) => console.warn(`[warm-pool] reapDeprecatedSpares: ${e?.message}`));

  const maintainCfg = async (cfg: PoolConfig): Promise<void> => {
    try {
      // Build the snapshot template on EVERY ready host the first time we
      // see it. Without this, only the first host that ran a builder has
      // the snapshot, and provisionPoolVM scheduling onto a different host
      // 500s on restore_clone for that host's lifetime.
      for (const hostId of hostIds) {
        const k = `${hostId}|${cfg.snapshotName}`;
        // Trust the host's reported inventory: if it already carries this
        // snapshot (heartbeat scan or event-driven completion update), don't
        // re-bake it — adopt into the in-memory cache and move on.
        if (!snapshotsBuiltPerHost.get(k) && hostSnaps.get(hostId)?.has(cfg.snapshotName)) {
          snapshotsBuiltPerHost.set(k, true);
        }
        if (snapshotsBuiltPerHost.get(k)) continue;
        // Exponential backoff after consecutive failures (see BUILD_BACKOFFS_MS).
        const lastFail = lastBuildFailure.get(k);
        const fails    = buildFailCount.get(k) ?? 0;
        const cooldown = BUILD_BACKOFFS_MS[Math.min(fails, BUILD_BACKOFFS_MS.length) - 1] ?? 0;
        if (lastFail && Date.now() - lastFail < cooldown) continue;
        const ok = await buildSnapshotTemplate(cfg, hostId);
        if (ok) { snapshotsBuiltPerHost.set(k, true); buildFailCount.delete(k); lastBuildFailure.delete(k); }
        else    { lastBuildFailure.set(k, Date.now()); buildFailCount.set(k, fails + 1); }
      }

      // Don't provision until EVERY ready host has the template built. Otherwise
      // schedule() can pick a host that hasn't built it yet and we burn 25
      // doomed restore_clone commands that sit in_progress for the reconciler's
      // 5-min visibility_timeout (verified on May 21: 25 zombie pool VMs from
      // exactly this race after draining + rebuilding warm-base-256).
      if (!hostIds.every(h => snapshotsBuiltPerHost.get(`${h}|${cfg.snapshotName}`))) return;

      // Promote any running spare whose runtime is now ready → claimable.
      await promoteReadySpares(cfg).catch((e: any) => console.warn(`[warm-pool] promote ${cfg.template}: ${e?.message}`));

      const target = effectiveSpareTarget(cfg);
      const have = await poolSize(cfg);
      if (have > target) {
        // Trim overshoot: warm-pool drift can land us above target if a
        // refill cycle raced a topup, or if a sandbox got returned to the
        // pool unexpectedly. Delete the excess (oldest first, queue real
        // sandbox.delete commands so the host-agent reaps the CH process).
        const excess = have - target;
        const [tpl] = await db.select().from(templates)
          .where(and(eq(templates.name, cfg.template), eq(templates.state, "ready")))
          .orderBy(sql`created_at DESC`)
          .limit(1);
        if (tpl) {
          const r = await db.execute(sql`
            SELECT id, host_id FROM ${sandboxes}
             WHERE org_id = ${POOL_ORG_ID}
               AND template_id = ${tpl.id}
               AND cpu = ${cfg.cpu} AND ram_mb = ${cfg.ramMb} AND disk_gb = ${cfg.diskGb}
               AND state IN ('provisioning','running')
               AND deleted_at IS NULL
               AND COALESCE(metadata->>'snapshotBuilder','false') = 'false'
             ORDER BY created_at ASC
             LIMIT ${excess}
          `);
          for (const row of (r as any[])) {
            await enqueueHostCommand({
              hostId: row.host_id, sandboxId: row.id,
              op: "sandbox.delete", payload: { sandboxId: row.id },
            });
            await db.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, row.id));
          }
          if ((r as any[]).length) console.log(`[warm-pool] trim ${cfg.template}: ${(r as any[]).length} excess pool VMs`);
        }
      }
      const need = Math.max(0, target - have);
      for (let i = 0; i < need; i++) {
        await provisionPoolVM(cfg);
      }
    } catch (e: any) {
      console.warn(`[warm-pool] maintain ${cfg.template}/${cfg.ramMb}MB error: ${e.message}`);
    }
  };

  // Bounded parallelism ACROSS templates. The old serial sweep let one slow
  // or doomed capture head-of-line block every other template's snapshot
  // bake — observed live: a fresh project's seed waited >12 min behind a
  // rotted seed's 240s abort train plus a dead generation's rebake. Three
  // workers pull from a shared cursor; per-host order WITHIN one template
  // stays serial (one builder VM per host at a time, as before).
  const cfgs = effectivePoolConfigs();
  let nextCfg = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, cfgs.length) }, async () => {
      while (nextCfg < cfgs.length) {
        const cfg = cfgs[nextCfg++]!;
        await maintainCfg(cfg);
      }
    }),
  );

  // Garbage-collect pool failed-start leftovers. Each warm-pool builder or
  // refill that fails leaves a row in 'failed-start' state with deleted_at
  // NULL — capacity was released on the transition, but the row sits in
  // the sandboxes table forever. Prod was seeing 2000+ such rows within
  // 2 days, all from the kortix-8g builder timing out on the old 30 s
  // ceiling. They carry no useful telemetry (no exec history, no user
  // payload) so a hard-delete past 1 hour is safe.
  //
  // Delete host_commands first — sandbox_id has no FK so a sandboxes
  // delete leaves ghost rows that the reconciler only sweeps on a 5 min
  // cycle. Doing both in order keeps the integrity-check (e2e flow 30)
  // green and matches the reconciler's "no orphan command" invariant.
  await db.execute(sql`
    DELETE FROM ${hostCommands}
     WHERE sandbox_id IN (
       SELECT id FROM ${sandboxes}
        WHERE org_id = ${POOL_ORG_ID}
          AND state = 'failed-start'
          AND created_at < NOW() - INTERVAL '1 hour'
     )
  `);
  await db.execute(sql`
    DELETE FROM ${sandboxes}
     WHERE org_id = ${POOL_ORG_ID}
       AND state = 'failed-start'
       AND created_at < NOW() - INTERVAL '1 hour'
  `);
}

// Snapshot-builder leak cleanup lives in reconciler.ts
// (reconcileSnapshotBuilderRows) — causal, no time threshold.

export function startPoolMaintenance(): void {
  if (started) return;
  started = true;
  (async () => {
    await ensurePoolOrg();
    while (true) {
      await maintainOnce();
      await Bun.sleep(2000);
    }
  })().catch((e) => console.error(`[warm-pool] maintenance loop crashed: ${e}`));
}
