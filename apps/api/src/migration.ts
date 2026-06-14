// Cross-host sandbox migration.
//
// Mechanism (works for sim multi-host on same physical box and for real cluster):
//   1. If sandbox is running, queue sandbox.stop on the source host. Wait for
//      state='stopped' (existing pauseAndSave path — produces stop-snap on disk).
//   2. Copy /var/dnah/data/vms/<id>/ from source.dataRoot → target.dataRoot.
//      • Same physical box: cp -a --reflink=auto (instant on XFS).
//      • Different boxes: rsync -a -e ssh source:.../vms/<id>/ target_ip:.../vms/.
//   3. UPDATE sandboxes SET host_id = target.id.
//   4. Queue sandbox.start on the target host. Wait for state='running'.
//   5. Cleanup source's vms/<id>/ dir (best-effort).
//
// State machine: running → migrating → starting → running. (Or stopped if user
// passed `keep_stopped=true`.)

import { db } from './db/client';
import { sandboxes, hosts, hostCommands, volumes } from './db/schema';
import { eq, sql, and, isNull } from 'drizzle-orm';
import { enqueueHostCommand } from './hostCommandPolicy';

export type MigrateOpts = { targetHostId: string; keepStopped?: boolean };

export async function migrateSandbox(sandboxId: string, opts: MigrateOpts): Promise<{ ok: true; targetHostId: string; finalState: string }> {
  const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!sbx || sbx.deletedAt) throw new Error('sandbox not found');
  if (sbx.hostId === opts.targetHostId) throw new Error('already on target host');
  if (!['running', 'stopped', 'migrating'].includes(sbx.state)) throw new Error(`sandbox in ${sbx.state}, can't migrate`);

  // Volume safety gate. v1 volumes are host-local ext4 files with NO cross-host
  // transfer (hosts/host-agent/.../volumes.go) — migration moves only vms/<id>/,
  // not volumes/. Moving a sandbox with an attached volume would silently leave
  // the data on the source: the VM boots on the target without it and the volume
  // row strands pointing at a sandbox that's no longer co-located. Fail closed —
  // the caller must detach first. (Host-loss failover routes through here too:
  // the volume is already gone with the dead host, so refusing surfaces that
  // honestly instead of a silent partial restore.)
  const attached = await db.select({ id: volumes.id }).from(volumes).where(and(
    eq(volumes.attachedTo, sandboxId),
    eq(volumes.state, 'attached'),
    isNull(volumes.deletedAt),
  ));
  if (attached.length) {
    const ids = attached.map((v) => v.id).join(', ');
    throw new Error(
      `cross-host move refused: sandbox has attached volume(s) [${ids}] which are ` +
      `host-local in v1 and cannot follow. Detach them first ` +
      `(POST /v1/volumes/:id/detach), then migrate.`,
    );
  }

  const [src] = await db.select().from(hosts).where(eq(hosts.id, sbx.hostId!)).limit(1);
  const [tgt] = await db.select().from(hosts).where(eq(hosts.id, opts.targetHostId)).limit(1);
  if (!src) throw new Error('source host row missing');
  if (!tgt) throw new Error('target host not found');
  // Snapshot-compatibility gate. CH's --restore must (1) pass a bitwise CPUID
  // subset check at VCPU init and (2) KVM_SET_TSC_KHZ to the *source* host's TSC
  // frequency. (1) fails across vendors/microarchs; (2) fails (EINVAL) whenever
  // the source and target TSC frequencies differ and the target CPU lacks TSC
  // scaling — which Haswell does. We learned this the hard, empirical way
  // (2026-06-14): migrating an E5-2620 v3 @ 2.40GHz snapshot onto an E3-1231 v3
  // @ 3.40GHz host passed the CPUID check ("No CPU incompatibility detected")
  // and then died at resume with `SetTscKhz(Invalid argument)`. Both are
  // "intel-haswell" — so the microarch (or even microarch+region) anchor is too
  // coarse: same-microarch SKUs can have different base/TSC clocks.
  //
  // The only key that captures BOTH constraints without an EVC/baseline scheme
  // is the full CPU MODEL string (e.g. "Intel(R) Xeon(R) CPU E5-2620 v3 @
  // 2.40GHz") — it pins vendor + microarch + clock, so identical model ⟺ CH
  // restore succeeds (region-independent: S3 CAS moves the bytes cross-DC fine).
  // This is the "migrate only between identical CPUs" policy real clouds use
  // when EVC is off. Hosts report metadata.cpuModel (host-agent family.CPUModel).
  // Until BOTH sides report it, fall back to the conservative FULL-family match
  // (region included) — which correctly refuses today's fr-par↔waw-3 pair.
  const srcModel = ((src.metadata as any)?.cpuModel ?? '').trim();
  const tgtModel = ((tgt.metadata as any)?.cpuModel ?? '').trim();
  if (srcModel && tgtModel) {
    if (srcModel !== tgtModel) {
      throw new Error(
        `incompatible-CPU migration refused: source ${src.id} cpu="${srcModel}" but ` +
        `target ${tgt.id} cpu="${tgtModel}". CH restore requires an identical CPU model ` +
        `(same CPUID + TSC frequency — Haswell has no TSC scaling, so a different clock ` +
        `dies at resume with SetTscKhz EINVAL). Pick a target with cpu="${srcModel}".`,
      );
    }
  } else if ((src.family || tgt.family) && src.family !== tgt.family) {
    throw new Error(
      `cross-family migration refused: source ${src.id} family=${src.family} ` +
      `target ${tgt.id} family=${tgt.family} (cpuModel not yet reported by both hosts; ` +
      `using the conservative full-family match). CH /restore would fail.`,
    );
  }
  const srcRoot = (src.metadata as any)?.dataRoot ?? '/var/dnah/data';
  const tgtRoot = (tgt.metadata as any)?.dataRoot ?? '/var/dnah/data';
  if (Date.now() - tgt.lastHeartbeat.getTime() > 30000) throw new Error('target host unhealthy (heartbeat stale)');

  console.log(`[migrate] ${sandboxId}: ${src.id} (${srcRoot}) → ${tgt.id} (${tgtRoot})`);
  const startedRunning = sbx.state === 'running';
  // Hoisted out of the try below so the post-migration summary log can read them.
  let fastPathOk = false;
  let fetchMs = 0;
  let fetchResult: any = null;

  // Wrap the byte-moving steps: any failure after we flip to a transient state
  // ('migrating'/'starting') would otherwise strand the row there forever — no
  // reconciler path repairs a stuck migration. On failure we roll the sandbox
  // back to the SOURCE (its data + stop-snap there are untouched — Step 5
  // cleanup only runs on success) so a migration that can't complete is a
  // no-op, not a brick. `flipped` tracks whether host_id already points at the
  // target so the catch knows to undo it.
  let flipped = false;
  try {
  // Step 1: stop on source if needed.
  if (startedRunning) {
    await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.stop',
      payload: { sandboxId },
    });
    await db.update(sandboxes).set({ state: 'migrating' }).where(eq(sandboxes.id, sandboxId));
    if (!await waitState(sandboxId, 'stopped', 30000)) throw new Error('stop on source did not complete');
  } else {
    // Stopped → cross-host transfer/fetch. The target host writes
    // partial files to its jail during the transfer; if state stays
    // 'stopped' and host_id still points at source, the target's
    // heartbeat will report the half-filled dir in diskJailDirs and
    // the CP's reap-query will tell the target to RemoveAll mid-write
    // (the query only spares host_id=this_host OR state='migrating').
    // Flip to migrating BEFORE the transfer so the reap-query keeps
    // the dir; restored to 'stopped' (or 'starting') below.
    await db.update(sandboxes).set({ state: 'migrating' }).where(eq(sandboxes.id, sandboxId));
  }

  // Step 2: get the sandbox's bytes onto the target host.
  //
  // Fast path (CAS): if the source host already uploaded S3 refs after
  // the last pause (sbx.snapRefs*Key columns populated, set via the
  // /internal/hosts/:id/sandboxes/:sbxId/snap-refs endpoint), the
  // target pulls rootfs + memory chunks from S3 in parallel. The
  // per-host /var/dnah/data/cas-chunks cache means any chunk already
  // on the target (zero pages, template-shared chunks, prior tenants)
  // is free — typical kortix-computer cross-host pull moves ~1-2 GB
  // over the wire vs. 17-25 GB for a full rsync.
  //
  // Slow path (rsync): everything else — sandbox built before the S3
  // upload feature, S3 upload still in flight, or PT_STOP_SNAP_S3
  // disabled on the source. The source host streams the bytes over
  // ssh to the target via the existing sandbox.transfer command.
  //
  // We always prefer fast path when refs exist AND the target host is
  // S3-capable. If fast path fails (S3 outage, target lacks S3 config),
  // we fall back to rsync rather than fail migration.
  // Freshness guard (defense in depth behind the host's snap-refs clear):
  // refs are only trustworthy if their upload belongs to the stop that put
  // the sandbox in its CURRENT stopped state. A disk-only stop (warm fork,
  // or the snapshot-safety gate's degrade) produces no upload, so refs from
  // a PRIOR full stop would point at stale RAM — restoring them cross-host
  // resurrects pre-stop memory. uploaded_at >= stopped_at iff the upload
  // happened for (or after) this stop; the async uploader always lands
  // after the stop transition, so legitimately-fresh refs pass. When in
  // doubt we fall back to rsync — slower, never wrong.
  // `sbx` was loaded ONCE at the top, BEFORE Step 1's stop. A running-migrate's
  // stop kicks an ASYNC snap→S3 upload that only lands ~tens of seconds later
  // (it POSTs snap-refs which sets snap_refs_uploaded_at). Reading the stale
  // top-of-function row here ALWAYS missed that upload → the fast path's refs
  // looked absent/stale → we fell to rsync, or raced a half-present transfer
  // and threw "transfer did not complete" (the first-attempt-fails-then-retry
  // bug, 2026-06-14). Re-read and POLL the row after the stop until the refs
  // belonging to THIS stop are fresh (uploaded_at >= stopped_at) or a deadline,
  // so the fast path is chosen on real, current refs. A stopped-migrate (no new
  // upload kicked) settles on the first read. If the upload never lands in time
  // (very large VM / slow WAN) we fall through to rsync — slower, never wrong.
  // Re-read the FULL row (not just the freshness fields): the fast-path fetch
  // payload below pulls rootfs/mem/sidecar keys + sizes, and those must be the
  // refs from THIS stop too — using the stale top-of-function `sbx` here would
  // make the decision fresh but fetch the PRIOR snapshot's chunks.
  // How long to wait for THIS stop's async S3 upload to land before we decide
  // fast-vs-rsync. Only wait when the SOURCE can actually produce S3 refs — a
  // non-S3 host never will, so don't burn time, fall straight through. The
  // upload is slow even for a tiny VM (measured ~45s for a 512 MiB VM — it's
  // dominated by per-chunk S3 existence checks at object-store RTT, not bytes),
  // and scales to minutes for multi-GB memory; wait generously on a
  // running-migrate (we just kicked the upload). A stopped-migrate's refs are
  // normally already settled — it exits on the first read — but allow a short
  // grace for an upload still in flight from a very recent stop. Cross-DC rsync
  // is NOT a usable fallback (no host↔host ssh between DCs), so on this fleet
  // the fast path has to win: the deadline must comfortably cover the upload.
  const srcS3Capable = !!(src.metadata as any)?.s3Configured;
  let cur = sbx;
  {
    const deadline = Date.now() + (!srcS3Capable ? 0 : startedRunning ? 240000 : 30000);
    for (;;) {
      const [r] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
      if (r) cur = r;
      const ok = !!(cur.snapRefsUploadedAt && (!cur.stoppedAt || cur.snapRefsUploadedAt >= cur.stoppedAt)
        && cur.snapRefsRootfsKey && cur.snapRefsMemKey);
      if (ok || Date.now() >= deadline) break;
      await Bun.sleep(250);
    }
  }
  const refsFresh = !!(cur.snapRefsUploadedAt && (!cur.stoppedAt || cur.snapRefsUploadedAt >= cur.stoppedAt));
  const haveS3Refs = !!(cur.snapRefsRootfsKey && cur.snapRefsMemKey) && refsFresh;
  const tgtS3Capable = !!(tgt.metadata as any)?.s3Configured;
  if (haveS3Refs && tgtS3Capable) {
    const fetchCmd = await enqueueHostCommand({
      hostId: tgt.id, sandboxId, op: 'sandbox.fetch_snap',
      payload: {
        sandboxId,
        refs: {
          rootfsManifestKey: cur.snapRefsRootfsKey,
          rootfsSizeBytes:   cur.snapRefsRootfsSize ?? 0,
          memManifestKey:    cur.snapRefsMemKey,
          memSizeBytes:      cur.snapRefsMemSize ?? 0,
          sidecarS3Key:      cur.snapRefsSidecarKey ?? '',
          s3Bucket:          cur.snapRefsBucket ?? '',
        },
      },
    });
    // 10 min cap: dominated by S3 GET throughput on the target, parallel
    // chunk fetches at default parallelism=16 — a fully cold 8 GiB pull
    // is ~30-60 s in a tight DC, way under the cap. The cap exists for
    // unhealthy target hosts where the cmd never gets picked up.
    const tFetch = Date.now();
    fastPathOk = await waitCommand(fetchCmd, 600000);
    fetchMs = Date.now() - tFetch;
    if (!fastPathOk) {
      console.warn(`[migrate] ${sandboxId}: S3 fast path failed (cmd=${fetchCmd} after=${fetchMs}ms), falling back to rsync`);
    } else {
      // Pull the fetch_snap result for the warm-vs-cold breakdown.
      // Used in the summary log line below + future Grafana panels.
      const r = await db.execute(sql`SELECT result FROM ${hostCommands} WHERE id = ${fetchCmd} LIMIT 1`);
      const row = (r as any[])[0];
      fetchResult = row?.result ?? null;
    }
  }
  if (!fastPathOk) {
    // Same-box vs cross-box decision for rsync source. Bug we hit:
    // null === null is true, so two distinct hosts both lacking
    // internalIp would have been classified as same-box. Only equate
    // when both sides actually have an internal IP set.
    const sameBox =
      src.publicIp === tgt.publicIp ||
      (!!src.internalIp && !!tgt.internalIp && src.internalIp === tgt.internalIp);
    const xferCmd = await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.transfer',
      payload: {
        sandboxId,
        targetPath: `${tgtRoot}/vms`,
        targetHost: sameBox ? '' : tgt.publicIp,
      },
    });
    // 10 min: a 16 GB rootfs over a 200 Mbps inter-host link sits around 11
    // min uncompressed, but rsync skips empty/sparse blocks so it's normally
    // ~3 min for kortix-computer. 60s was the original default and immediately
    // tripped on any sandbox bigger than ~1 GB.
    if (!await waitCommand(xferCmd, 600000)) throw new Error('transfer to target did not complete');
  }

  // Step 3: flip the host_id pointer.
  await db.update(sandboxes).set({ hostId: tgt.id }).where(eq(sandboxes.id, sandboxId));
  flipped = true;

  // Step 4: start on target if it was running before. If the sandbox
  // entered migration in state='stopped' (we forced 'migrating' for
  // the duration), restore 'stopped' now so callers don't see a
  // permanently-stuck 'migrating' row.
  if (startedRunning && !opts.keepStopped) {
    await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, sandboxId));
    await enqueueHostCommand({
      hostId: tgt.id, sandboxId, op: 'sandbox.start',
      payload: { sandboxId },
    });
    if (!await waitState(sandboxId, 'running', 30000)) throw new Error('start on target did not complete');
  } else if (!startedRunning) {
    await db.update(sandboxes).set({ state: 'stopped' }).where(eq(sandboxes.id, sandboxId));
  }
  } catch (e) {
    // Non-destructive rollback. If we already flipped host_id to the target,
    // point it back at the source — the source's VM dir + stop-snap are intact
    // (Step 5 cleanup is below the try, success-only), so the sandbox is fully
    // recoverable THERE, never on the half-migrated target (where e.g. a TSC/
    // CPUID-incompatible host just failed to resume it). If it was running,
    // restart it on the source so the migration is a true no-op; only if that
    // ALSO fails do we settle on 'stopped' (still /start-recoverable).
    if (flipped) {
      await db.update(sandboxes).set({ hostId: src.id }).where(eq(sandboxes.id, sandboxId)).catch(() => {});
      console.warn(`[migrate] ${sandboxId}: rolled host_id back to source ${src.id} after failure: ${(e as any)?.message}`);
    }
    let recovered = false;
    if (startedRunning && !opts.keepStopped) {
      try {
        await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, sandboxId));
        await enqueueHostCommand({ hostId: src.id, sandboxId, op: 'sandbox.start', payload: { sandboxId } });
        recovered = await waitState(sandboxId, 'running', 30000);
      } catch { recovered = false; }
    }
    if (!recovered) {
      await db.update(sandboxes).set({ state: 'stopped' }).where(eq(sandboxes.id, sandboxId)).catch(() => {});
    } else {
      console.log(`[migrate] ${sandboxId}: recovered running on source ${src.id} after failed migration`);
    }
    throw e;
  }

  // Step 5: cleanup source's dir (best-effort). Queued on source host-agent
  // because it has the file perms; result not awaited.
  await enqueueHostCommand({
    hostId: src.id, sandboxId, op: 'sandbox.delete_dir',
    payload: { sandboxId },
  });

  const [final] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);

  // FAA observability: single summary line per migration. Operator + future
  // metrics scraper can answer "is the fast path actually winning?" without
  // join-grepping host-agent + CP logs. Keys: via=fast|rsync, fetch_ms,
  // and the per-object byte breakdown for warm-vs-cold cache analysis
  // (chunks-from-S3 vs chunks-from-local-cache; the host-agent's
  // sandbox.fetch_snap result carries these).
  const fr = (fetchResult ?? {}) as any;
  const via = fastPathOk ? 'fast' : 'rsync';
  console.log(
    `[migrate] ${sandboxId}: ${src.id} → ${tgt.id} via=${via} fetch_ms=${fetchMs} ` +
    `rootfs_bytes=${fr.rootfsBytes ?? 0} mem_bytes=${fr.memBytes ?? 0} final=${final!.state}`,
  );
  return { ok: true, targetHostId: tgt.id, finalState: final!.state };
}

async function waitCommand(cmdId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row?.status === 'done') return true;
    if (row?.status === 'failed') return false;
    await Bun.sleep(25);
  }
  return false;
}

async function waitState(sandboxId: string, target: 'running' | 'stopped', timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return false;
    if (row.state === target) return true;
    if (row.state === 'failed-start') return false;
    await Bun.sleep(50);
  }
  return false;
}
