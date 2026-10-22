// Snapshot & fork. Sources: docs/snapshots.md (snapshot, restore, clone,
// fork, backup, scrub flags, what survives what, volumes interplay),
// docs/stateful-fork-snapshots.md (memory-warm forks via stateful templates;
// /fork is disk-only), docs/LIMITATIONS.md (what a snapshot preserves).

import { Call, Code, Fig, H2, T, TB } from './prose';

function FanOut() {
  const kids = Array.from({ length: 9 }, (_, i) => i);
  return (
    <svg viewBox="0 0 680 220" role="img" aria-label="One prepared sandbox, one snapshot, many clones">
      <rect x={10} y={84} width={150} height={52} fill="#0b0b0d" stroke="#8b7bff" />
      <text x={22} y={106} {...TB}>prepared sandbox</text>
      <text x={22} y={124} {...T}>deps, data, config</text>
      <rect x={220} y={84} width={130} height={52} fill="#0b0b0d" stroke="#34343b" />
      <text x={232} y={106} {...TB}>snapshot</text>
      <text x={232} y={124} {...T}>scrubbed disk</text>
      <path d="M160 110 H220" stroke="#55555c" />
      {kids.map((i) => {
        const y = 14 + i * 22;
        return (
          <g key={i}>
            <path d={`M350 110 C 410 110, 410 ${y + 8}, 470 ${y + 8}`} stroke="#3a3a42" fill="none" />
            <rect x={470} y={y} width={16} height={16} fill={i % 4 === 0 ? '#8b7bff' : '#0b0b0d'} stroke="#8b7bff" />
            <text x={496} y={y + 12} {...T}>{i === 8 ? '… clone N' : `clone ${i + 1}`}</text>
          </g>
        );
      })}
    </svg>
  );
}

export default function SnapshotFork() {
  return (
    <>
      <H2 id="snapshot">A snapshot is a disk at an instant</H2>
      <p>
        A Platinum snapshot is a full copy of a sandbox’s disk at one point in time, page cache synced first so nothing written a
        moment ago is lost. You take one from a running sandbox, and it stays until you delete it. It is the building block for four
        different operations, each answering a different question: undo, duplicate, branch, recover.
      </p>
      <Code label="Take, list, restore, delete" lang="bash">{`
pt sandbox snapshot $SBX
pt sandbox snapshots $SBX
pt sandbox restore $SBX --snapshot snap_…
pt sandbox snapshot-rm $SBX snap_…
`}</Code>
      <p>
        A restore rolls the same sandbox back: files created after the snapshot are removed, files deleted after it come back. Every
        completed snapshot is recorded with an Ed25519-signed manifest.
      </p>

      <H2 id="four">Restore, clone, fork, backup</H2>
      <div className="tbl"><table>
        <thead><tr><th>Operation</th><th>You get</th><th>Use it to</th></tr></thead>
        <tbody>
          <tr><td><code>snapshot</code> → <code>restore</code></td><td>the same sandbox, rolled back</td><td>checkpoint and undo</td></tr>
          <tr><td><code>clone</code></td><td>a new sandbox from a snapshot</td><td>duplicate a prepared machine</td></tr>
          <tr><td><code>fork</code></td><td>a new sandbox beside the running parent</td><td>branch a live sandbox in one call</td></tr>
          <tr><td><code>backup</code> → <code>restore-from-backup</code></td><td>the same sandbox on a fresh host</td><td>recover from host loss</td></tr>
        </tbody>
      </table></div>
      <p>
        <code>fork</code> is snapshot and clone in one call. The parent keeps running untouched; the child cold-boots from the
        snapshot’s disk. <code>clone</code> lets you pick which snapshot to boot, so you can prepare once and clone from the same
        point as many times as you like. Backups run automatically every 60 minutes, off-host, and are what Platinum uses to bring a
        sandbox back on a new host when a machine is lost.
      </p>

      <H2 id="scrub">Scrub secrets before you share</H2>
      <p>
        The most common reason to snapshot is to hand a prepared machine to many agents. The most common mistake is handing them a
        credential with it. Snapshots take scrub flags that clean the disk <em>before</em> the copy is made, and a snapshot fails rather
        than capture a secret it could not remove:
      </p>
      <ul>
        <li><code>scrub_env</code> removes the named variables from the guest’s environment files, so a clone boots without them.</li>
        <li><code>clear_ssh_keys</code> empties every <code>authorized_keys</code> and deletes private keys, keeping public keys, <code>known_hosts</code> and config.</li>
        <li><code>clear_tmp</code> empties <code>/tmp</code> and <code>/var/tmp</code>.</li>
      </ul>
      <Code label="Snapshot a machine you intend to share" lang="bash">{`
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/snapshot" \\
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \\
  -d '{"scrub_env": ["OPENAI_API_KEY"], "clear_ssh_keys": true, "clear_tmp": true}'
`}</Code>
      <Call title="Note">Scrubbing changes the running sandbox too. Take the shareable snapshot from a sandbox you are done preparing, not from one an agent is still using.</Call>

      <H2 id="fanout">Fanning out</H2>
      <p>
        The pattern for one state into many agents is short: prepare a sandbox until it is exactly what every agent should start from,
        scrub it, snapshot it once, then clone that snapshot as many times as you have work. Every clone is a full, isolated machine with
        its own kernel. Nothing one agent does reaches another.
      </p>
      <Fig caption="FIG. 1 — Prepare once, snapshot once, clone per task. Each clone is its own microVM.">
        <FanOut />
      </Fig>
      <Code label="Prepare once, clone per task" lang="ts">{`
const snap = await prepared.snapshot();               // the shared starting point
const agents = await Promise.all(
  tasks.map(() => prepared.clone({ snapshotId: snap.id })),
);
`}</Code>
      <p>
        Capacity is the honest limit. Each fork or clone reserves the parent’s full CPU, memory and disk, so how far you fan out is a
        question of how much compute you ask for, not of how many copies the storage layer can make.
      </p>

      <H2 id="undo">Checkpoints as undo</H2>
      <p>
        The smallest use of a snapshot is also the one agents need most: an undo button. Before a step that can go badly wrong (a
        migration, a dependency upgrade, a refactor across hundreds of files) the orchestrator snapshots the sandbox. If the step
        fails its checks, it restores; the files created since are gone, the files deleted since are back, and the agent tries a
        different plan from a known-good state.
      </p>
      <Code label="Checkpoint, try, roll back" lang="ts">{`
const cp = await sbx.snapshot();
try {
  (await sbx.sh("npm run migrate && npm test")).check();   // throws on a non-zero exit
} catch {
  await sbx.restore({ snapshotId: cp.id });
  await sbx.waitRunning();
}
`}</Code>
      <p>
        <code>clone</code> and <code>fork</code> answer a related question, try several plans at once. Fork the sandbox three times,
        give each child a different plan, keep the winner and delete the rest. The parent never stops while its children run.
      </p>

      <H2 id="eval">A worked example: an evaluation fleet</H2>
      <p>
        Evaluations are where one-state-into-many earns its keep. Every run must start from exactly the same machine, or the scores
        measure the environment instead of the agent. The recipe:
      </p>
      <ol>
        <li><strong>Prepare.</strong> Create one sandbox, install the toolchain, check out the repository at the commit under test, warm any caches.</li>
        <li><strong>Seal.</strong> Snapshot it with <code>scrub_env</code> for any key you used while preparing, <code>clear_ssh_keys</code> and <code>clear_tmp</code>.</li>
        <li><strong>Fan out.</strong> Clone the snapshot once per task. Every clone boots from the same disk; none can see another.</li>
        <li><strong>Collect.</strong> Have each run write its result into its own directory of a results volume, then read them all with <code>vol.files</code>, no sandbox needed.</li>
        <li><strong>Clean up.</strong> Delete the clones. Keep the snapshot if you will rerun the suite; it stays until you delete it.</li>
      </ol>
      <p>
        Because every clone is a fresh boot of a sealed disk, a run that corrupts its machine, fills its disk or leaves a background
        process behind affects nothing but itself. Rerunning a failed task is cloning the same snapshot again.
      </p>

      <H2 id="survives">What survives what</H2>
      <div className="tbl"><table>
        <thead><tr><th>Operation</th><th>Disk</th><th>Memory and processes</th></tr></thead>
        <tbody>
          <tr><td><code>stop</code> / <code>start</code></td><td>kept</td><td>kept where possible</td></tr>
          <tr><td><code>archive</code> / <code>start</code></td><td>kept, in cold storage</td><td>kept where possible</td></tr>
          <tr><td><code>snapshot</code> / <code>restore</code></td><td>as of the snapshot</td><td>restarted</td></tr>
          <tr><td><code>clone</code>, <code>fork</code></td><td>as of the snapshot</td><td>restarted, in a new sandbox</td></tr>
          <tr><td><code>backup</code> / <code>restore-from-backup</code></td><td>as of the backup</td><td>restarted, on a fresh host</td></tr>
        </tbody>
      </table></div>
      <p>
        The rule is easy to remember: only stopping keeps a sandbox’s running state. Everything that makes a copy, or moves a sandbox
        to a new host, starts from the disk alone, so <code>/tmp</code> is gone and processes start again.
      </p>

      <H2 id="memory">Memory: what carries over</H2>
      <p>
        Snapshots, and therefore restore, clone and fork, hold the <strong>disk only</strong>. Files and on-disk state carry over; live
        processes, open sockets and anything that lived only in memory do not. A clone boots fresh from the files.
      </p>
      <p>
        When the starting point must include running processes (a warmed-up language server, a loaded model, a dev server already
        listening) use a <strong>stateful template</strong> instead. Its build waits for your readiness condition and snapshots the
        running VM, memory included, on every host; each sandbox created from it resumes that image with processes mid-flight. Stop and
        start of a single sandbox also keeps memory where it can, so pausing an agent and resuming it later picks up exactly where it was.
      </p>

      <H2 id="volumes">Snapshots and volumes</H2>
      <p>
        A snapshot covers a sandbox’s own disk, not the volumes mounted into it. A volume keeps its own history, with its own tags,
        restores and forks. That split is useful: the machine is the tool, the volume is the work. Clone the tool a hundred thousand
        times; let every clone mount the same volume of shared data, read-only, and a per-agent directory of its own.
      </p>
      <p>
        One rule follows from it: <code>clone</code> and <code>fork</code> refuse with <code>volume_busy</code> while the source has
        volumes mounted. Detach them, branch the sandbox, and attach them to the children.
      </p>
    </>
  );
}
