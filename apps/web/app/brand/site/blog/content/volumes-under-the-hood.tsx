// Volumes under the hood. Sources (origin/main): docs/internal/volume-fanout-plan.md
// (map, measured fan-out, fixes A1-C5); hosts/host-agent/internal/vold/commit.go:59-62
// (freeze, epoch switch, thaw, upload, head CAS); apps/api/src/vol/driveSync.ts:1-27;
// apps/api/src/vol/driveLog.ts:1-40; hosts/host-agent/cmd/host-agent/vol_sync.go:23-46;
// apps/api/src/vol/mounts.ts:677-695 (drive-log policy); docs/internal/volume-node-share.md
// and apps/api/src/config.ts:714-722 (node share, chunked, prewarm, L2: flags, default off).
// Measured on production 2026-10-22 (scratchpad voltest/results.md).

import { Call, Code, Fig, H2, T, TB } from './prose';

function Layers() {
  const row = (y: number, label: string, sub: string, stroke = '#34343b') => (
    <g>
      <rect x={120} y={y} width={440} height={44} fill="#0b0b0d" stroke={stroke} strokeWidth={1} />
      <text x={340} y={y + 19} textAnchor="middle" {...TB}>{label}</text>
      <text x={340} y={y + 35} textAnchor="middle" {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 300" role="img" aria-label="The layers between a guest's ext4 and object storage">
      {row(10, 'guest · ext4 at /data', 'an ordinary filesystem inside the microVM', '#3d6bff')}
      {row(66, 'virtio-blk disk, hot-plugged per mount', 'ch-remote add-disk; the guest mounts it by serial')}
      {row(122, 'ublk device · private copy-on-write overlay', 'this mount’s writes, over a shared base image')}
      {row(178, 'base image · 1 MiB content-addressed blocks', 'host block cache, shared by every mount on the host')}
      {row(234, 'object storage · source of truth', 'blocks, commit images and indexes', '#5e5e64')}
      <g stroke="#5e5e64" strokeWidth={1}>
        {[54, 110, 166, 222].map((y) => <line key={y} x1={340} x2={340} y1={y} y2={y + 12} />)}
      </g>
    </svg>
  );
}

function Pipeline() {
  const b = (x: number, w: number, label: string, sub: string, stroke = '#34343b') => (
    <g>
      <rect x={x} y={40} width={w} height={58} fill="#0b0b0d" stroke={stroke} strokeWidth={1} />
      <text x={x + w / 2} y={64} textAnchor="middle" {...TB}>{label}</text>
      <text x={x + w / 2} y={82} textAnchor="middle" {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 190" role="img" aria-label="A commit: freeze, switch epoch, thaw, upload, swap head; then merge and fan out">
      {b(4, 120, 'freeze', 'guest fs, briefly')}
      {b(134, 120, 'epoch', 'new overlay, thaw')}
      {b(264, 120, 'upload', 'dirty blocks only')}
      {b(394, 120, 'head', 'fast append or merge', '#3d6bff')}
      {b(524, 152, 'fan out', 'change log + sync', '#3d6bff')}
      <g stroke="#5e5e64" strokeWidth={1}>{[124, 254, 384, 514].map((x) => <line key={x} x1={x} x2={x + 10} y1={69} y2={69} />)}</g>
      <text x={4} y={130} {...T}>the guest keeps writing as soon as the epoch switches; the upload runs behind it</text>
      <text x={4} y={150} {...T}>a commit based on head and covering the whole volume appends; anything else becomes a merge job</text>
    </svg>
  );
}

export default function VolumesUnderTheHood() {
  return (
    <>
      <H2 id="problem">The problem with sharing a disk</H2>
      <p>
        The easy way to share files between machines is a network filesystem. Platinum tried it: for two months shared volumes reached
        guests through virtio-fs. The device itself, not the storage behind it, caused wedged restores, ghost PCI devices after memory
        restores, processes stuck in uninterruptible sleep on a degraded mount, and no cross-guest file locks. Pause, resume, memory
        snapshots and moving a sandbox between hosts are core to Platinum, and a shared device in a running VM fights all of them.
      </p>
      <p>
        So a Platinum volume is built the other way around. Every mount is a private, local disk, and the sharing happens below and around
        it: in content-addressed storage, in commits, in a merge, and in a change log that carries closed files between mounts.
      </p>

      <H2 id="layers">Every mount is its own disk</H2>
      <Fig caption="From the guest’s ext4 down to object storage. The top three layers exist once per mount; the bottom two are shared.">
        <Layers />
      </Fig>
      <p>
        When a sandbox mounts a volume, its host creates a <strong>ublk</strong> block device for that mount: a private copy-on-write overlay
        over the volume’s base image. The host hot-plugs it into the microVM as a virtio-blk disk, and the guest mounts ext4 from it by its
        serial number. That is why a mount looks like <code>/dev/vdb on /data type ext4</code> inside the VM, and why programs get real
        local file semantics.
      </p>
      <p>
        The base image is made of 1 MiB blocks addressed by their content. A host keeps one block cache shared by every mount on it, so the
        tenth sandbox on a host to mount a volume reads blocks the first one already fetched. Object storage holds the blocks, each commit’s
        image and its index, and is the source of truth: no host, and no sandbox, owns a volume.
      </p>
      <p>
        Two consequences follow. Mounting a volume never copies it; a mount starts reading immediately and fetches blocks as they are
        touched. And there is no ceiling on how many sandboxes mount one volume: the per-host limit is on block devices (1,024), and the
        per-sandbox limit is 8 private mounts.
      </p>

      <H2 id="commit">How a write becomes a version</H2>
      <Fig caption="One commit, on the host. The guest is frozen only for the epoch switch.">
        <Pipeline />
      </Fig>
      <p>
        A commit runs on the host: it freezes the guest’s filesystem, switches the overlay to a new epoch, thaws the guest, uploads the
        dirty blocks of the closed epoch, and swaps the volume’s head with a compare-and-swap. The guest is paused for the epoch switch, not
        for the upload, so a sandbox keeps writing while its last commit is still on its way to storage.
      </p>
      <p>
        Commits start on their own: in the background while a mount has uncommitted changes, when a program calls <code>fsync</code> or you
        run <code>sync</code>, and when the sandbox stops, pauses or is deleted, or the mount is detached. <code>pt-vol commit</code> asks
        for one and waits until it is durable.
      </p>
      <p>
        What happens to the commit next depends on what it was based on. If the mount was at head and the mount covers the whole volume,
        the commit simply becomes the new head (a fast append). Otherwise it becomes a side commit, and a merge job folds it into head. Merges
        run on a gateway host with a userspace ext4 reader, one batch in flight per volume, so the volume’s history stays a single ordered
        line no matter how many sandboxes write to it.
      </p>

      <H2 id="fanout">How changes reach the other mounts</H2>
      <p>
        For a drive-mode volume (the default) there are two lanes, and they exist because the merge is the slow, authoritative path:
      </p>
      <ul>
        <li>
          <strong>The change log.</strong> After a writer’s commit is durable, its host appends one entry per file it created, replaced,
          moved or deleted to a per-volume, ordered log. Files of up to 64 KiB travel inside the entry, and those entries go out while the
          commit’s blocks are still uploading. Every other writable drive mount is told to read the log from its cursor and apply the
          entries, each guarded by the file version it was based on.
        </li>
        <li>
          <strong>The sync.</strong> When head moves, every live mount that does not show that head yet gets a sync. Its host commits what
          the mount holds, diffs the result against head, and writes head’s changes into the running filesystem file by file: atomic
          replaces, new directories, deletes. Nothing is unmounted, so open files and working directories never block it.
        </li>
      </ul>
      <p>
        The log is advisory and fast; the sync is what guarantees convergence. If two writers race on the same path through the log, the
        entry is marked contested and never served, and the merge decides. A mount that misses an entry still converges at its next sync,
        and a reconcile pass runs every minute as the backstop for anything missed.
      </p>
      <Call title="Measured on production, Oct 22, 2026">
        Two sandboxes on one drive volume: a closed file reached the other mount in <strong>1.40 s</strong> at the median (p90 1.52 s).
        With 9 writers and a reader all mounting the whole volume, all 9 files arrived, in 4–25 s (median 11.6 s). With 34 writers and a
        reader, all 34 arrived; the first 21 within 15.5–23.5 s, the rest later. No write was lost in any round, and the file API agreed
        with every mount.
      </Call>
      <p>
        The numbers show the real shape of the system today. One writer is a second and a half away from everyone else. Many writers on the
        whole volume at once queue behind one merge per volume, and every whole-volume writer is also a receiver of everyone else’s changes,
        so latency grows with the number of writers. Correctness does not.
      </p>

      <H2 id="hundreds">What it took to fan out</H2>
      <p>
        The workload that shaped the current design is one parent and many children: each child writes its own folder, the parent reads
        them all, and the results outlive every sandbox. A production run with 40 concurrent children in October measured a median of 23
        seconds before the parent saw a child’s result, and found the failure modes behind it. The fixes, all on <code>main</code>:
      </p>
      <ul>
        <li><strong>Subdir writers use the change log.</strong> Children mounting their own subdir now append to the log, so their results reach the parent without waiting for merges.</li>
        <li><strong>No sync for untouched subtrees.</strong> A merge whose jobs all wrote other folders marks a subdir mount current, so 40 children no longer send each other 39 pointless syncs.</li>
        <li><strong>Attach is idempotent.</strong> An identical live mount is replayed instead of failing, and a re-read that lost its database connection is retried, which removed the 409-after-503 failure.</li>
        <li><strong>Narrower waits.</strong> A new mount waits only for writers that were leaving the volume when it started, not for every writer that ever leaves.</li>
      </ul>
      <p>
        If you are building the parent-and-children pattern, mount each child with a <code>subdir</code> of its own and the parent on the
        whole volume. That is the shape the system is tuned for, and it is also the shape that never produces a conflict.
      </p>

      <H2 id="next">What is behind a flag</H2>
      <p>
        Several pieces of the next order of magnitude are already in the code and switched off by default. We name them so nothing here is
        read as shipped:
      </p>
      <ul>
        <li><strong>Node share</strong>: one replica of a volume per compute node, served to every sandbox on that node at the file level, aiming for milliseconds between sandboxes on the same node. Off by default; <code>pt vol limits</code> reports <code>node_share false</code> for organizations without it.</li>
        <li><strong>A regional block cache</strong> between host caches and object storage, and <strong>prewarming</strong> a host’s cache when a mount lands there.</li>
        <li><strong>Chunked format</strong>: commits stored as content-defined chunks deduplicated across an organization’s volumes.</li>
      </ul>
      <Code label="Check what your organization runs" lang="bash">{`
pt vol limits      # node_share, per-volume size, commits per minute, mount caps
`}</Code>

      <H2 id="limits">Where it still hurts</H2>
      <p>
        Two things we saw on production that you should plan for. First, bursts of API calls: with 35 sandboxes calling the API at once,
        between 5 and 9 calls per round came back <code>503</code> with “database connection reset”, “database unavailable” or “overloaded,
        retry”. Those were sandbox <code>exec</code> calls, not volume operations, and every one is safe to retry; the SDKs retry for you.
        Second, many simultaneous whole-volume writers: their changes arrive, but in tens of seconds rather than one or two. Give writers
        their own subdir, and the change log keeps them near the one-writer number.
      </p>
    </>
  );
}
