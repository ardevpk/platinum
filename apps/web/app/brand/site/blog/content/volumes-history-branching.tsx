// Volumes: history, tags, restore and branching. Sources (origin/main): docs/volumes.md
// (history retention, tag/untag, restore, fork, `at` reads, limits); apps/api/src/config.ts:1036
// (flags.vol_fork_grow, default on). Measured on production 2026-10-22: pt vol log,
// tag → rm → restore, fork in 1.3 s for 199 files, a fork keeps its source's sync mode.

import { Call, Code, Fig, H2, T, TB } from './prose';

function Branches() {
  return (
    <svg viewBox="0 0 680 220" role="img" aria-label="A volume's history with a tag, a restore and a fork">
      <line x1={30} x2={650} y1={70} y2={70} stroke="#3d6bff" strokeWidth={1.4} />
      {[60, 150, 240, 330, 420, 510, 600].map((x, i) => (
        <g key={x}>
          <rect x={x - 6} y={64} width={12} height={12} fill={i === 3 ? '#3d6bff' : '#0b0b0d'} stroke="#3d6bff" />
          <text x={x} y={52} textAnchor="middle" {...T}>c{40 + i}</text>
        </g>
      ))}
      <text x={330} y={32} textAnchor="middle" {...TB}>tag: before-migration</text>
      <text x={600} y={100} textAnchor="middle" {...T}>restore → c46 = c43</text>
      <path d="M330 76 V150 H560" fill="none" stroke="#a3a3ab" strokeWidth={1.2} strokeDasharray="4 4" />
      <rect x={560} y={136} width={100} height={28} fill="#0b0b0d" stroke="#a3a3ab" />
      <text x={610} y={154} textAnchor="middle" {...TB}>fork: data-exp</text>
      <text x={30} y={196} {...T}>volume “data”: one ordered line of commits. A fork is a new, independent volume from any commit.</text>
    </svg>
  );
}

export default function VolumesHistoryBranching() {
  return (
    <>
      <H2 id="versions">Every commit is a version of the whole volume</H2>
      <p>
        A volume is not just a folder that happens to persist. Every commit, from any mount, from the file API or from a merge, is a complete
        version of the whole volume, and the volume keeps a line of them. That gives agents something a plain disk never does: a way back, and
        a way sideways.
      </p>
      <Fig caption="History, a tag that pins a version, a restore that makes it current again, and a fork that branches from it.">
        <Branches />
      </Fig>
      <Code label="Read the history" lang="bash">{`
$ pt vol log data
ID                             KIND   WHEN                 AUTHOR              FILES  OVERWROTE  TAGS
vc_01M5GHR3YA0AMDP8CV9RKNC2D2  api    2026-10-22 00:56:32  api_key:key_…       199    -          -
vc_01M5GHP34FEBWFQMA0KZP8JZFR  merge  2026-10-22 00:55:30  system              197    -          -
vc_01M5GHNNWZ5N53CRFMY1WBRR11  merge  2026-10-22 00:55:18  system              194    -          -
`}</Code>
      <p>
        That is real output from our production test: merges folding many sandboxes’ commits into head, then one write through the file API,
        each with its author and its file count. The dashboard shows the same history and lets you browse the files as of any commit.
      </p>
      <p>
        History keeps the newest 50 commits and the last 7 days of commits, thinned to one per 10 minutes once they are older than an hour.
        Anything you want to keep longer, you tag.
      </p>

      <H2 id="read-at">Reading the past without changing anything</H2>
      <p>
        Every read takes an <code>at</code>: a commit id or a tag. List, stat or read a file as it was, with no restore and no new commit. This
        is the cheapest way to compare what an agent produced before and after a change.
      </p>
      <Code label="TypeScript SDK" lang="ts">{`
const before = await vol.files.readText("/report.md", { at: "before-migration" });
const now    = await vol.files.readText("/report.md");
const tree   = await vol.files.list("/", { recursive: true, at: "vc_01M5GHP34F…" });
`}</Code>

      <H2 id="tags">Tags pin a version</H2>
      <p>
        A tag points a name at a commit, head by default, and moves if you tag the name again. A tagged commit is kept until the tag is removed,
        whatever the retention window says. A volume holds up to 100 tags.
      </p>
      <Code label="CLI" lang="bash">{`
pt vol tag data before-migration         # pin head
pt vol tag data nightly-2026-10-22       # one per run, if you like
`}</Code>

      <H2 id="restore">Restore makes an old version current, without losing the new one</H2>
      <p>
        <code>restore</code> adds a new commit whose contents match the version you name. Nothing is rewritten and nothing is lost: the version
        you replaced stays in history and can be restored in turn. Running mounts pick up the restore like any other change: drive mounts on
        their own, git mounts at their next pull.
      </p>
      <Call title="Measured on production, Oct 22, 2026">
        We tagged head as <code>before-cleanup</code>, deleted the directory <code>/w10</code> through the file API (a later list returned{' '}
        <code>path_not_found</code>), then ran <code>pt vol restore … before-cleanup</code>: all 9 files of <code>/w10</code> were back.
      </Call>

      <H2 id="fork">Fork is branching</H2>
      <p>
        <code>fork</code> creates a new, independent volume from any commit of another. It is instant whatever the volume’s size, because a fork
        shares the source’s blocks and only stores what changes afterwards. The fork keeps the source’s sync mode, and is made at your
        organization’s current per-volume size limit if the source was smaller; its filesystem takes the extra space the next time it is mounted
        writable.
      </p>
      <Code label="CLI" lang="bash">{`
pt vol fork data data-experiment --at before-migration
pt sandbox create -t my-template -v data-experiment:/data
`}</Code>
      <Call title="Measured on production, Oct 22, 2026">
        Forking a 199-file volume at a tag took <strong>1.3 s</strong> end to end from the CLI. The fork reported 199 files, the same logical
        size, a <code>forked_from</code> reference and the source’s <code>sync_mode: drive</code>.
      </Call>
      <p>
        A fork is a branch in the sense that matters for agents: a full, writable copy that diverges freely without touching the original. It is
        not a branch in the git sense of something you merge back automatically: volumes have no merge between volumes. To bring results back,
        copy the files you want into the original (<code>pt vol cp</code> down from the fork, then up into the original), or mount both and
        copy inside a sandbox.
      </p>

      <H2 id="swarms">Patterns for agent swarms</H2>
      <ul>
        <li>
          <strong>Checkpoint before anything risky.</strong> Tag head before a migration, a refactor or a long autonomous run. If it goes wrong,
          restore the tag; if it goes right, the tag is a free record of the starting point.
        </li>
        <li>
          <strong>One branch per experiment.</strong> Fork the prepared dataset or workspace once per variant, mount each fork into its own
          fleet, and compare outputs with <code>at</code> reads or by mounting the forks side by side read-only.
        </li>
        <li>
          <strong>A shared trunk with private folders.</strong> Keep one drive volume as the trunk, give every agent a <code>subdir</code> to
          write, and let a coordinator read the whole volume. Conflicts cannot happen, and history still records every agent’s every commit.
        </li>
        <li>
          <strong>Reproducible evaluations.</strong> Use a git-mode volume, tag the version every run starts from, and mount it read-only. Every
          agent in the fleet sees exactly the same files until you decide otherwise.
        </li>
      </ul>

      <H2 id="limits">Limits</H2>
      <p>
        Stored data per volume, counting history and tags, is capped at four times the volume’s size, so a volume that churns through large
        files will thin its own history sooner. Tags per volume: 100. Deleting a volume deletes its history too, and is refused while any sandbox
        has it mounted. A fork is a volume in its own right, with its own name, history and tags.
      </p>
    </>
  );
}
