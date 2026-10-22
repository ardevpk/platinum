// Volumes and shared state. Sources (origin/main): docs/volumes.md (git-mode commit,
// pull, busy rule, merge reasons, no locks); apps/api/src/vol/service.ts:221-223 (drive
// default); hosts/host-agent/cmd/host-agent/vol_sync.go:23-46 (drive sync steps);
// hosts/host-agent/internal/volimg/merge.go:28-32, 640-720, 788-830 (keep-both, newest
// write keeps the path, " (conflict …)" names, MaxConflictCopies = 3, same bytes no
// conflict); commits d888505cd (#1368 SQLite), c3ffc5203 (#1459 ignore list),
// 8d39a3e92 (#1370 read-only views). Measured on production 2026-10-22.

import { Call, Code, Fig, H2, T, TB } from './prose';

function Modes() {
  const col = (x: number, title: string, lines: string[], stroke: string) => (
    <g>
      <rect x={x} y={14} width={318} height={206} fill="#0b0b0d" stroke={stroke} strokeWidth={1} />
      <text x={x + 16} y={40} {...TB}>{title}</text>
      {lines.map((l, i) => <text key={l} x={x + 16} y={68 + i * 22} {...T}>{l}</text>)}
    </g>
  );
  return (
    <svg viewBox="0 0 680 236" role="img" aria-label="Drive mode and git mode compared">
      {col(10, 'drive · default', ['writes leave on their own', 'other mounts catch up on their own', 'applied file by file, open files fine', 'same file, two writers: keep both', 'newest write keeps the path', 'older one beside it: (conflict …)', 'read-only mounts: live views'], '#3d6bff')}
      {col(352, 'git · explicit', ['writes leave on commit', 'others see them after a pull', 'pull swaps the disk: refuses if busy', 'same file, two commits: later wins', 'result lists overwritten paths', 'replaced versions stay in history', 'read-only mounts: pull to update'], '#5e5e64')}
    </svg>
  );
}

export default function VolumesSharedState() {
  return (
    <>
      <H2 id="question">The question every shared folder answers</H2>
      <p>
        When hundreds of agents mount the same volume, two questions decide whether the result is useful: <em>when</em> does one agent see
        what another wrote, and <em>what happens</em> when two of them change the same file? A Platinum volume answers both through its sync
        mode. This article explains both modes exactly, with the numbers we measured on production.
      </p>
      <Fig caption="The two sync modes. New volumes are drive volumes.">
        <Modes />
      </Fig>

      <H2 id="drive">Drive mode: mounts that keep themselves in step</H2>
      <p>
        Drive is the default for every new volume. Nobody runs a command: what one mount writes travels to the others on its own, in both
        directions.
      </p>
      <ul>
        <li><strong>Push.</strong> A mount commits in the background while it has changes. After the commit is durable, the files it created, replaced, moved or deleted go into the volume’s ordered change log; small files go inside the entries themselves.</li>
        <li><strong>Pull.</strong> Every other writable mount reads the log and applies the entries, and whenever the volume’s head moves past a mount, a sync brings the mount up to it. Both write into the running filesystem file by file, with atomic replaces, so a program with files open is never in the way.</li>
      </ul>
      <Call title="Measured on production, Oct 22, 2026">
        One writer, one reader, both mounting the whole volume: a closed file appeared on the other side in <strong>0.81–1.74 s</strong>{' '}
        in 12 of 13 runs (median 1.40 s), once in 10.7 s. Nobody ran <code>sync</code>, <code>commit</code> or <code>pull</code>.
      </Call>
      <p>
        Two things are worth knowing about what “a change” is. The unit is a <strong>closed file</strong>: an editor that writes a temporary
        file and renames it over the original produces one clean replace, and that is what the other mounts receive. And a few paths never
        travel: <code>node_modules/</code>, <code>.venv/</code>, <code>venv/</code>, <code>__pycache__/</code> and <code>.next/</code>, plus
        whatever a <code>.ptignore</code> at the volume root lists (a gitignore subset). They are still committed and kept, so the mount that
        wrote them keeps them across its own stop and start; they simply are not pushed into other sandboxes, which would rebuild them
        anyway.
      </p>

      <H2 id="drive-conflicts">Drive mode conflicts: nothing is lost</H2>
      <p>
        When two mounts change the same file before either has seen the other’s version, the merge keeps both. The newer write, by its write
        time, keeps the path. The older one is written beside it with a dated name. Identical bytes are not a conflict at all.
      </p>
      <Code label="Two sandboxes wrote shared.txt at the same moment" lang="bash">{`
$ ls /data
shared (conflict 2026-10-22 0033).txt    # from-s1, the older write
shared.txt                               # from-s2, the newer write
`}</Code>
      <p>
        That listing is from production, and every mount and the file API showed the same two files. A path collects at most{' '}
        <strong>three</strong> conflict copies; when nine sandboxes wrote one file at once we got the winner plus{' '}
        <code>(conflict 2026-10-22 0040)</code>, <code>… 0040 2)</code> and <code>… 0040 3)</code>, and the other versions remained in the
        volume’s history rather than in the folder. A copy of a copy is named after the original, never{' '}
        <code>x (conflict …) (conflict …)</code>.
      </p>
      <p>
        Some files are not safe to treat one at a time. A SQLite database moves with its journal and WAL files as one set, and two writers
        of the same database resolve to the newest write rather than a file-by-file mix. A directory and a file that collide at one path keep
        both too: the directory stays, and the file goes beside it as a conflict copy.
      </p>

      <H2 id="git">Git mode: explicit commit and pull</H2>
      <p>
        A git volume makes every step yours. Each mount is a private working copy; your writes stay in that sandbox until they are committed,
        and other sandboxes’ commits reach you when you pull. Commits still happen on their own (about every five seconds while a mount has
        changes, on <code>sync</code> or <code>fsync</code>, and on stop, pause, delete or detach), so in practice the explicit step is the
        pull.
      </p>
      <Code label="Inside a sandbox" lang="bash">{`
pt-vol commit /data   # durable when it returns; prints commit_id and overwritten paths
cd / && pt-vol pull /data
`}</Code>
      <p>
        A pull commits your pending changes, then switches the mount to the volume’s latest version as a whole. Because it swaps the disk, a
        mount never changes under a running program on its own, and a pull refuses with <code>volume_busy</code> while any process has a file
        open on the mount or its working directory inside it; the error names each one by pid, command and path. A sandbox that stops and
        starts again pulls every mount to the latest version as it starts.
      </p>
      <p>
        Commits from different mounts merge file by file, and the last commit to land wins each file it changed, as a whole file:
      </p>
      <ul>
        <li>Files you did not touch are kept, whoever changed them.</li>
        <li>If you change a file another commit also changed, your version wins and the result lists it as <code>newer_remote_replaced</code>.</li>
        <li>If you change a file another commit deleted, your file comes back (<code>resurrected</code>).</li>
        <li>If you delete a file another commit changed, their version stays (<code>skipped</code>).</li>
        <li>Deleting a directory keeps files another commit added inside it.</li>
      </ul>
      <Call title="Measured on production, Oct 22, 2026">
        Sandbox g1 committed <code>same.txt</code>; a second later g2 committed its own <code>same.txt</code>. g2’s result read{' '}
        <code>{'{"outcome":"merged","overwritten":[{"path":"/same.txt","reason":"newer_remote_replaced"}]}'}</code>, and the file API
        returned g2’s version. Before its pull, g2 had not seen g1’s earlier file after 20 seconds.
      </Call>

      <H2 id="readonly">Read-only mounts</H2>
      <p>
        A read-only mount refuses writes inside the sandbox. On a drive volume it is a live view: it catches up file by file like any other
        mount, never hides a file mid-update and never waits on open files. On a git volume it stays on its version until you pull. Either way,
        read-only is the right mount for model weights, datasets and a shared task description that many agents read and none should change.
      </p>

      <H2 id="guarantees">What is guaranteed, and what is not</H2>
      <ul>
        <li><strong>Whole files.</strong> Changes travel as whole files. Two writers are never mixed inside one file.</li>
        <li><strong>Nothing silently lost.</strong> In drive mode the losing version sits beside the winner (up to three copies per path); in both modes every replaced version stays in history and can be read or restored.</li>
        <li><strong>One ordered history.</strong> Every commit, from every mount and from the file API, lands in one sequence per volume.</li>
        <li><strong>Convergence.</strong> Every live mount catches up to head; a missed change arrives at the next sync, and a reconcile runs every minute.</li>
        <li><strong>No locks.</strong> There are no locks across sandboxes. Two agents that must not overwrite each other should write different files, or different subdirs.</li>
        <li><strong>Seconds, not microseconds.</strong> This is not a coherent shared memory. One writer reaches others in about a second and a half; many writers on the whole volume take longer (see <a href="/brand/site/blog/volumes-under-the-hood">under the hood</a>).</li>
      </ul>

      <H2 id="choose">Choosing a mode</H2>
      <p>
        Use <strong>drive</strong> when agents should simply see each other’s work: a shared workspace, a results folder a coordinator reads,
        a team drive. Use <strong>git</strong> when each agent should work against a fixed version and decide when to take in others’ changes:
        reproducible evaluations, migrations, anything where a file changing mid-run is a bug. Either way, the pattern that scales best is the
        same: one subdir per writer, the whole volume for the reader.
      </p>
      <Code label="Switch a volume’s mode" lang="bash">{`
pt api PATCH /v1/volumes/data -d '{"sync_mode": "git"}'
pt vol info data          # sync_mode  git
`}</Code>
    </>
  );
}
