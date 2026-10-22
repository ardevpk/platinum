// Volumes, explained: the user's view. Sources (origin/main): docs/volumes.md
// (create, mount, attach, files API, limits, errors); apps/api/src/vol/service.ts
// parseSyncMode (new volumes default to drive); apps/api/src/api/volumes.ts
// (sync_mode on create, open and PATCH); commit 5222aed2f (#1304, drive mode).
// Measured on production 2026-10-22 (scratchpad voltest/results.md).

import { Call, Code, Fig, H2, T, TB } from './prose';

function Overview() {
  const box = (x: number, y: number, w: number, h: number, stroke = '#34343b') => (
    <rect x={x} y={y} width={w} height={h} fill="#0b0b0d" stroke={stroke} strokeWidth={1} />
  );
  return (
    <svg viewBox="0 0 680 270" role="img" aria-label="One volume, mounted into three sandboxes and reached by the file API">
      {box(250, 18, 180, 60, '#3d6bff')}
      <text x={340} y={42} textAnchor="middle" {...TB}>volume “data”</text>
      <text x={340} y={60} textAnchor="middle" {...T}>files · every version · tags</text>
      {box(14, 170, 150, 62)}
      <text x={89} y={194} textAnchor="middle" {...TB}>sandbox A</text>
      <text x={89} y={212} textAnchor="middle" {...T}>/data · read/write</text>
      {box(184, 170, 150, 62)}
      <text x={259} y={194} textAnchor="middle" {...TB}>sandbox B</text>
      <text x={259} y={212} textAnchor="middle" {...T}>/home · subdir</text>
      {box(354, 170, 150, 62)}
      <text x={429} y={194} textAnchor="middle" {...TB}>sandbox C</text>
      <text x={429} y={212} textAnchor="middle" {...T}>/models · read-only</text>
      {box(524, 170, 142, 62, '#5e5e64')}
      <text x={595} y={194} textAnchor="middle" {...TB}>file API · CLI</text>
      <text x={595} y={212} textAnchor="middle" {...T}>no sandbox</text>
      <g stroke="#3d6bff" strokeWidth={1.2} fill="none">
        <path d="M89 170 V120 H300 V78" /><path d="M259 170 V130 H320 V78" />
        <path d="M429 170 V130 H360 V78" /><path d="M595 170 V120 H380 V78" strokeDasharray="4 4" />
      </g>
    </svg>
  );
}

export default function Volumes() {
  return (
    <>
      <H2 id="what">What a volume is</H2>
      <p>
        A Platinum sandbox is a small, sealed computer: a microVM with its own kernel and its own disk. That isolation is the point,
        and it is also the problem the moment an agent’s work has to outlive the machine it ran on, or has to be read by another
        agent. A <strong>volume</strong> is the answer: a named, persistent disk stored apart from any one sandbox. Any sandbox in your
        organization can mount it, you can read and write its files with no sandbox running, and every change is kept as a version you
        can browse, tag, restore or fork.
      </p>
      <Fig caption="One volume, many readers and writers: mounts inside sandboxes, plus the file API and CLI from anywhere.">
        <Overview />
      </Fig>
      <p>
        This is the first of four articles. This one is the user’s view: what to call and what you get back. The others go deeper:{' '}
        <a href="/brand/site/blog/volumes-under-the-hood">how one volume mounts into hundreds of sandboxes</a>,{' '}
        <a href="/brand/site/blog/volumes-shared-state">how mounts share state and settle conflicts</a>, and{' '}
        <a href="/brand/site/blog/volumes-history-branching">history, tags, restore and branching</a>.
      </p>

      <H2 id="create">Create, open and delete</H2>
      <p>
        <code>create</code> makes a new volume and fails with <code>volume_exists</code> if the name is taken; <code>open</code> returns
        the volume with that name and creates it when it does not exist. A temporary volume deletes itself when your code is done with it,
        or about ten minutes after the SDK’s last heartbeat if your process dies first.
      </p>
      <Code label="CLI" lang="bash">{`
pt vol create data
pt vol list
pt vol info data
pt vol rename data data-v2
pt vol delete data-v2        # refuses with volume_busy while any sandbox mounts it
`}</Code>
      <Code label="TypeScript SDK" lang="ts">{`
const vol = await client.volumes.open("data");      // get or create
await using scratch = await client.volumes.temp();  // gone when this scope ends
`}</Code>
      <p>
        Deleting a volume deletes its files and its history, so it is refused while a sandbox has it mounted. The dashboard’s Volumes tab
        does all of this too, and adds a file browser, history and a mount picker.
      </p>

      <H2 id="mount">Mount it into sandboxes</H2>
      <p>
        Pass volumes when you create a sandbox, keyed by the path to mount at. A mount can be the whole volume, one directory of it
        (<code>subdir</code>, created if missing), or read-only. Mounts are ready before your code starts.
      </p>
      <Code label="Three kinds of mount" lang="bash">{`
pt sandbox create -t my-template \\
  -v data:/data \\
  -v users:/home/app:subdir=/users/42 \\
  -v models:/models:ro
`}</Code>
      <p>
        On a running sandbox, <code>attach</code> mounts a volume (it waits up to 30 seconds and returns the mount) and{' '}
        <code>detach</code> commits first, then unmounts. The same volume can be mounted by many sandboxes at once, and more than once in
        one sandbox. A mount path is absolute, is not <code>/</code>, does not sit under a system directory such as <code>/usr</code> or{' '}
        <code>/etc</code>, and does not overlap another mount on the same sandbox. Mounting needs a template built since volumes
        launched; an older one fails with <code>template_lacks_volume_support</code>.
      </p>
      <p>
        Inside the VM a mount is an ordinary ext4 filesystem on its own disk. On production today it shows up like any other drive:
      </p>
      <Code label="Inside the sandbox" lang="bash">{`
$ mount | grep /data
/dev/vdb on /data type ext4 (rw,nosuid,nodev,noatime,discard)
`}</Code>
      <p>
        That matters more than it sounds: programs see a real local filesystem with real file semantics, not a network share. Databases,
        compilers and package managers behave as they do on a laptop.
      </p>

      <H2 id="modes">Two ways mounts stay in step</H2>
      <p>
        Every volume has a <strong>sync mode</strong>, and it decides how changes travel between the sandboxes that mount it.
      </p>
      <ul>
        <li>
          <strong>Drive</strong> is the default for every new volume. Mounts stay in step on their own: what one sandbox writes reaches
          the others without anyone running a command, and when two sandboxes change the same file, both versions are kept.
        </li>
        <li>
          <strong>Git</strong> is explicit. Each mount is a private working copy; writes leave it when they are committed and reach another
          mount when that mount pulls. When two commits change the same file, the later one wins the path and the result tells you which
          paths were overwritten.
        </li>
      </ul>
      <p>
        <code>pt vol info</code> shows a volume’s mode. Volumes created before drive mode shipped stayed git. You choose the mode with{' '}
        <code>sync_mode</code> on the API’s create, open and update calls; the CLI and SDKs do not take it as an option yet, so use the
        raw API for a git volume:
      </p>
      <Code label="A git-mode volume" lang="bash">{`
pt api POST /v1/volumes -d '{"name": "experiments", "sync_mode": "git"}'
pt api PATCH /v1/volumes/experiments -d '{"sync_mode": "drive"}'   # switch later
`}</Code>
      <Call title="Measured on production, Oct 22, 2026">
        A file closed in one sandbox appeared in a second sandbox mounting the same drive volume in <strong>1.40 s at the median</strong>{' '}
        (p90 1.52 s, 13 samples, one outlier at 10.7 s), with no commit or pull run by anyone. On a git volume the second sandbox still did
        not see the file 20 seconds later; one <code>pt-vol pull /data</code> brought it in.
      </Call>
      <p>
        The whole of <a href="/brand/site/blog/volumes-shared-state">the shared-state article</a> is about these two modes: when a change
        lands, what a conflict produces, and what each guarantees.
      </p>

      <H2 id="files">Files without a sandbox</H2>
      <p>
        You never need a running machine to reach a volume. The file API, the SDKs’ <code>vol.files</code> and <code>pt vol</code> read,
        write, list, copy, move and remove files directly. Each write, copy, move or remove is one commit, and mounts pick it up like any
        other change. <code>pt vol cp</code> copies in every direction: a <code>NAME:/path</code> operand is a volume, anything else is
        local, and <code>-</code> is stdin or stdout.
      </p>
      <Code label="CLI" lang="bash">{`
pt vol cp ./config.json data:/config.json      # upload (creates the volume if missing)
pt vol cat data:/config.json
pt vol ls data:/ -r
pt vol cp -r ./dataset data:/dataset           # a tree; unchanged data is not sent again
pt vol cp -r data:/results ./results           # and back
`}</Code>
      <p>
        On production a single small upload became a commit in 1.4 seconds. Directory uploads skip data the volume already holds, so
        re-uploading a tree after small changes is fast. A single REST write is capped at 64 MiB; the SDKs switch to a chunked upload above
        that on their own.
      </p>

      <H2 id="in-vm">Commands inside the sandbox</H2>
      <p>
        Every volume-capable template ships <code>pt-vol</code>, a small helper for scripts and agents running inside the VM:
      </p>
      <Code label="Inside the sandbox" lang="bash">{`
pt-vol status /data   # mount state and uncommitted bytes
pt-vol commit /data   # returns once the commit is durable
pt-vol pull /data     # git mode: switch the mount to the latest version
sync                  # starts a commit within moments, without waiting
`}</Code>
      <p>
        It exits <code>0</code> on success, <code>2</code> when the mount is busy, <code>3</code> when the operation failed and{' '}
        <code>4</code> when the path is not on a volume; add <code>--json</code> for machine-readable output.
      </p>

      <H2 id="limits">Limits worth knowing</H2>
      <ul>
        <li>Volumes per organization: 3 on <code>free</code>, 10 on <code>t1</code>, 25 from <code>t2</code>.</li>
        <li>Size of one volume: 10 GiB, 50 GiB, 100 GiB on those tiers; stored data including history is capped at four times that.</li>
        <li>Commits per minute, per mount: 30, 120, 600. Faster commits wait their turn rather than fail.</li>
        <li>Mounts per sandbox: 8 private mounts (each is a disk in the VM), 64 in total. There is no limit on how many sandboxes mount one volume.</li>
        <li>A <code>subdir</code> mount’s directory: 10 GiB. Tags per volume: 100. Uploads in progress per organization: 4.</li>
      </ul>
      <p>
        <code>pt vol limits</code> prints your organization’s current values and usage. A full volume behaves like a full disk inside the
        sandbox.
      </p>

      <H2 id="fit">What volumes are for</H2>
      <p>
        Volumes fit data that should outlive a sandbox and be shared by several: a home directory per user (one volume, a subdir each),
        agent memory and working state across sessions, model weights and datasets mounted read-only, and build caches, checkpoints and
        outputs you want to keep or roll back. They are not a lock service: there are no locks across sandboxes, so give each writer its
        own files or its own subdir, or coordinate writers yourself. The next article shows what the platform does so that hundreds of
        sandboxes can share one volume anyway.
      </p>
    </>
  );
}
