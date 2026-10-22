// How Platinum Volumes work. Source: docs/volumes.md (mounts, commit, pull,
// merge rules, files API, history, limits); apps/api/src/config.ts flags for
// node share and chunked format (described as rolling out: they ship behind
// flags that default off).

import { Call, Code, Fig, H2, T, TB } from './prose';

function MergeDiagram() {
  const box = (x: number, y: number, w: number, h: number, stroke = '#34343b') => (
    <rect x={x} y={y} width={w} height={h} fill="#0b0b0d" stroke={stroke} strokeWidth={1} />
  );
  return (
    <svg viewBox="0 0 680 250" role="img" aria-label="Two mounts commit into one volume head; a third pulls">
      {box(250, 20, 180, 56, '#3d6bff')}
      <text x={340} y={44} textAnchor="middle" {...TB}>volume “data” · head</text>
      <text x={340} y={62} textAnchor="middle" {...T}>commit c41 → c42 → c43</text>
      {box(20, 160, 180, 62)}
      <text x={110} y={184} textAnchor="middle" {...TB}>sandbox A · /data</text>
      <text x={110} y={202} textAnchor="middle" {...T}>working copy · writes</text>
      {box(250, 160, 180, 62)}
      <text x={340} y={184} textAnchor="middle" {...TB}>sandbox B · /data</text>
      <text x={340} y={202} textAnchor="middle" {...T}>working copy · writes</text>
      {box(480, 160, 180, 62)}
      <text x={570} y={184} textAnchor="middle" {...TB}>sandbox C · /data:ro</text>
      <text x={570} y={202} textAnchor="middle" {...T}>read-only · pulls</text>
      <g stroke="#3d6bff" strokeWidth={1.2} fill="none">
        <path d="M110 160 V110 H300 V76" /><path d="M340 160 V76" /><path d="M380 76 V110 H570 V160" strokeDasharray="4 4" />
      </g>
      <text x={150} y={104} {...T}>commit (every ~5 s, sync, stop)</text>
      <text x={420} y={104} {...T}>pull (on request, on start)</text>
      <text x={250} y={140} {...T}>per-file merge: last commit wins each file</text>
    </svg>
  );
}

export default function Volumes() {
  return (
    <>
      <H2 id="why">Why a sandbox needs a volume</H2>
      <p>
        A Platinum sandbox is a small, sealed computer: a microVM with its own kernel and its own disk. That isolation is the
        point, and it is also the problem the moment an agent’s work has to outlive the machine it ran on, or has to be seen by
        another agent. You can snapshot a sandbox’s disk, and you can fork it, but a snapshot is a copy of one machine at one
        instant. It is not a place several machines write to.
      </p>
      <p>
        A <strong>volume</strong> is that place. It is a named, persistent disk stored apart from any one sandbox. Any sandbox in
        your organization can mount it, you can read and write its files straight from the API with no sandbox running, and every
        change is kept as a version you can browse, tag, restore or fork. This article walks through how that works, from the
        moment a mount appears inside a VM to the merge rule that decides what happens when two agents change the same file.
      </p>
      <Code label="Create one, mount it" lang="bash">{`
pt vol create data
pt sandbox create -t my-template -v data:/data -v models:/models:ro
`}</Code>
      <p>
        Mounting needs a template built since volumes launched (an older one fails with <code>template_lacks_volume_support</code>);
        build one once from any image and create sandboxes from it. Mounts are ready before your code starts.
      </p>

      <H2 id="working-copy">Every mount is a working copy</H2>
      <p>
        The most important idea in Platinum Volumes is that <strong>a mount is a private working copy</strong>, not a window onto
        a shared disk. Inside the sandbox, <code>/data</code> behaves like any local filesystem: fast reads, fast writes, normal
        POSIX semantics. Those writes stay inside that sandbox until they are committed. Other sandboxes see them only after they
        pull.
      </p>
      <p>
        That design choice is deliberate. A live shared filesystem across many machines either needs locks (and then one slow
        writer stalls everyone) or gives up consistency in ways that are hard to reason about. A working copy gives each agent a
        normal disk to work against and moves the sharing to two explicit moments, commit and pull, where the rules are simple
        enough to state in a paragraph.
      </p>
      <p>A few mount options shape what an agent gets:</p>
      <ul>
        <li><strong><code>subdir</code></strong> mounts one directory of the volume as the mount’s root, and creates it if missing. One volume can hold a home directory per user, each sandbox seeing only its own.</li>
        <li><strong><code>read_only</code></strong> makes writes inside the sandbox fail. A pull still brings in new commits, so read-only mounts are how you share data that many agents read and few write.</li>
        <li>The same volume can be mounted by many sandboxes at once, and more than once in one sandbox. You can also attach a volume to a running sandbox and detach it again; detach commits first.</li>
      </ul>
      <Fig caption="FIG. 1 — Two writable mounts commit into the volume’s head; a read-only mount pulls. The merge is per file.">
        <MergeDiagram />
      </Fig>

      <H2 id="commit">Commits happen on their own</H2>
      <p>
        You rarely have to think about committing. A mount commits by itself <strong>about every 5 seconds</strong> while it has
        uncommitted changes, whenever you run <code>sync</code> or a program calls <code>fsync</code> on the mount, and when the
        sandbox stops, pauses or is deleted, or the volume is detached. An agent that writes a result and exits has, in practice,
        already committed it.
      </p>
      <p>When you do need a commit to be durable before the next step, ask for one and wait:</p>
      <Code label="Inside the sandbox" lang="bash">{`
pt-vol commit /data     # returns once the commit is durable
pt-vol status /data     # mount state and uncommitted bytes
sync                    # starts a commit within moments, without waiting
`}</Code>
      <p>
        From outside, the SDKs and the API do the same: <code>sbx.volumes.get("/data").commit()</code> returns a
        <code> commit_id</code> and an <code>overwritten</code> list, which matters in the next section. Commits that arrive faster
        than your tier’s per-minute rate wait for their turn rather than fail.
      </p>

      <H2 id="merge">The per-file merge</H2>
      <p>
        When two sandboxes change the same volume, their commits merge <strong>file by file</strong>. The last commit to land wins
        each file it changed, as a whole file. Nothing is ever mixed inside a file, which is the property that keeps the system
        predictable: a JSON config, a SQLite file or a model checkpoint is always one writer’s complete version, never a splice.
      </p>
      <ul>
        <li>Files you did not touch are kept, whoever changed them.</li>
        <li>If you change a file another commit also changed, your version wins; the commit result lists the path in <code>overwritten</code> with the reason <code>newer_remote_replaced</code>.</li>
        <li>If you change a file another commit deleted, your file comes back (<code>resurrected</code>).</li>
        <li>If you delete a file another commit changed, their version stays and the path is listed in <code>skipped</code>.</li>
        <li>Deleting a directory keeps any files another commit added inside it (<code>dir_kept_unseen_children</code>).</li>
      </ul>
      <p>
        Every replaced version stays in history, so an overwritten file can be read back or restored. The merge never silently
        loses data; it picks a winner per file and tells you about it.
      </p>
      <Call title="Design rule">There are no locks across sandboxes. Coordinate writers yourself, or give each writer its own files or its own <code>subdir</code>. Most agent fleets do the latter and never meet a conflict.</Call>

      <H2 id="pull">Pull, and the busy rule</H2>
      <p>
        A pull commits your pending changes, then switches the mount to the volume’s latest version. A mount never changes under a
        running program on its own: if a process has a file open on the mount, or its working directory inside it, the pull fails
        with <code>volume_busy</code> and lists each holder by pid, command and path. Close those files (and <code>cd /</code> in
        a shell) and pull again.
      </p>
      <Code label="Pull from outside or inside" lang="bash">{`
pt vol pull $SBX:/data       # from your machine
pt-vol pull /data            # from a shell inside the sandbox
`}</Code>
      <p>
        A sandbox that stops and starts again pulls each mount to the latest version as it starts. So the common lifecycle, start an
        agent, let it work, stop it, needs no explicit pulls at all: every start sees the newest state of every volume it mounts.
      </p>

      <H2 id="files">Files without a sandbox</H2>
      <p>
        Many jobs that touch a volume do not need a computer. Seeding a dataset, reading a report an agent wrote, editing a config
        for the next run: all of these go through <code>vol.files</code>, which reads and writes the volume directly. Each write,
        copy, move or remove is one commit, and running mounts see it after their next pull.
      </p>
      <Code label="The files API" lang="bash">{`
pt vol cp ./config.json data:/config.json
pt vol cat data:/config.json
pt vol ls data:/ -r
pt vol cp -r --overwrite ./dataset data:/dataset
`}</Code>
      <p>
        Uploads are incremental: data the volume already holds is not sent again, so re-uploading a large tree after a small change
        is fast. Reads take an <code>at</code> parameter, a commit id or a tag, to see the volume as it was. Reads never follow
        symlinks.
      </p>

      <H2 id="history">History, tags, restore and fork</H2>
      <p>
        Every commit is a version of the whole volume. You can list them newest first, pin one with a tag, make an old one current
        again, or start a new, independent volume from it.
      </p>
      <Code label="History" lang="bash">{`
pt vol log data
pt vol tag data before-migration
pt vol restore data before-migration
pt vol fork data data-experiment --at before-migration
`}</Code>
      <ul>
        <li><strong>Restore</strong> adds a new commit whose contents match the one you name. Nothing is lost; the replaced version stays in history.</li>
        <li><strong>Fork</strong> creates a new volume from any commit, instantly, whatever the volume’s size.</li>
        <li><strong>Tags</strong> keep a commit for as long as the tag exists. Untagged history keeps the newest 50 commits and the last 7 days, thinned to one per 10 minutes once older than an hour.</li>
      </ul>

      <H2 id="fleets">One volume, a whole fleet</H2>
      <p>
        Volumes are built for the case where one agent is not the unit of work: a fleet of hundreds of thousands of agents that
        should all start from the same files and the same state. The model above scales to that because every mount is independent.
        Adding a sandbox adds a working copy; it does not add a participant to a lock or a consensus round.
      </p>
      <p>The shape that works at that scale:</p>
      <ul>
        <li><strong>Shared, read-mostly data</strong> (model weights, datasets, a repository checkout, a tool cache) lives in one volume, mounted read-only into every sandbox. One write through <code>vol.files</code> or one commit updates it; every sandbox picks it up on its next pull or start.</li>
        <li><strong>Per-agent state</strong> lives in a <code>subdir</code> of a second volume, one directory per agent, so writers never contend for the same file and the per-file merge never has to pick a winner.</li>
        <li><strong>Results</strong> flow back through commits and are read with the files API, without waking a single sandbox.</li>
      </ul>
      <p>
        The work in flight is about not copying the same bytes once per sandbox. <strong>Node share</strong>, rolling out now, serves
        a volume from one replica per compute node to every sandbox on that node that asks for it, instead of one private disk per
        mount. A <strong>chunked volume format</strong>, also rolling out, stores files as content-defined chunks deduplicated across
        your organization, so sessions that write the same files store them once. Both are opt-in per organization while they roll
        out, and a mount that cannot use them falls back to a private copy rather than failing.
      </p>

      <H2 id="limits">What volumes are not</H2>
      <p>
        A volume is not a live shared folder. Two running sandboxes do not see each other’s writes until one commits and the other
        pulls, and nothing locks a file across machines. If two agents must edit one file in real time, give them a coordinator, or
        give them separate files.
      </p>
      <p>
        Limits are per organization and per tier: up to 25 volumes of 100 GiB each on <code>t2</code> and up, 8 private mounts and 64
        mounts in total per sandbox, and stored data per volume (history and tags included) of up to four times its size. A full
        volume behaves like a full disk. Read your current limits with <code>pt vol limits</code>.
      </p>
      <p>
        That is the whole system: working copies, automatic commits, a per-file merge with an audit trail, explicit pulls, a files
        API, and history you can rewind. Small enough to hold in your head; enough to give a fleet of agents one shared memory.
      </p>
    </>
  );
}
