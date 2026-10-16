# Start kinds

Every way a user waits for a sandbox, timed to the **first command** (TTFC): from
the call that starts the operation until an `exec` in the guest returns. Every
sample is also checked. A resume must bring back the same machine:

- the RAM bytes written before the stop;
- a process started before the stop;
- the clock within 2.5 s.

A cold boot posing as a resume **fails** instead of counting as a fast start.

Run them with `giga.py run --target <t> --category startkind`.

| check | cost | what it measures | prod analogue | prod metric |
|---|---|---|---|---|
| `create.hot_template` | light | create from a template already prepared on the host | the common create | `prod_tail.py` create p50/p90; `prod_effect.py --metric create` |
| `create.shape_small` | light | 1 vCPU / 1 GB create | small agent boxes | same, filtered by shape |
| `create.shape_large` | heavy | 4 vCPU / 8 GB create | large agent boxes | same |
| `create.cold_template` | destructive | first create after the host lost the prepared template: CAS materialize plus the one-time template jobs | a new template or a new host | `prod_tail.py` cold_fetch / boot_ladder causes |
| `create.burst4` | heavy | 4 creates at the same instant | ~13% of prod creates overlap another | `prod_tail.py` slow-create causes (clone_gate, hot_gate_wait) |
| `create.under_churn` | heavy | hot creates while 4 boxes stop/start in a loop | most prod creates run beside backups, snapshot saves and resumes | create p90 on busy hosts |
| `resume.local_fresh` | light | stop, then start within seconds | a quick re-open | `prod_effect.py --metric restore` (`stop_snapshot_resume`) |
| `resume.local_aged_2min` | light | stop, 2 min, start: the image may have left page cache | a re-open within minutes | `restore`; guest-ready-0216.md |
| `resume.local_aged_10min` | heavy | stop, 10 min, start: still kept locally at the 15-min TTL | a re-open within the keep | `restore` |
| `resume.remote` | destructive | stop; wait until the snapshot publishes; evict the local stop-snap as prod's evictor does; start. The snapshot is assembled through CAS | **~88% of prod resumes** at the 15-min keep (exam-v5) | `prod_effect.py --metric fetch` / `warm` / `rootfs` |
| `resume.disk_only` | heavy | a stopped box resized, so it cold-boots from its kept disk. The disk must survive; RAM is gone by contract | resize of a stopped box; a disk-only stop | `[resume-timing]` mode `disk_only` |
| `unarchive` | heavy | archive (disk to cold storage), then start. Docs: archive keeps memory and processes, so the state check applies | auto-archived boxes coming back | archive/unarchive commands; restore |
| `fork` | heavy | fork a running box: the child cold-boots from the parent's disk and must see its files; the parent keeps running | agent branching | fork/clone create timings |
| `snapshot_clone` | heavy | snapshot, then clone from it: the clone sees the snapshot's disk, not later writes | point-in-time branching | same |

## Reading a result

- `<kind>_ttfc`: what the user waited, one sample per cycle.
- `<kind>_api`: the create call alone.
- With host access (`meta.host_ssh`), `metrics.<kind>_host_p50` holds the host-agent's own phases for the same sandboxes:
  - for creates: `materialize`, `cloneRootfs`, `setupTAP`, `startVM`, `waitGuestReady`, `host_total` (the `[perf]` lines);
  - for resumes: `fetch_*` and `resume_*`, the `[resume-timing]` v2 phases, e.g. `fetch_memory_pagecache_warm` and `resume_guest_ready`.
- TTFC minus the host total is the API, polling and exec overhead.

## Rules the checks follow

- **Remote resume evicts only after the agent logs `snap → S3 elapsed=`.** Evicting an unpublished snapshot deletes the only complete copy and forces a lossy cold boot (twin, 2026-10-16). An unpublished cycle is skipped and noted, never timed.
- **Resumes reuse one sandbox for all their cycles.** Creates make a fresh one per sample.
- **Prod-light runs at most 4 sandboxes:** one sample per create kind, 2 fresh resume cycles and one 2-min aged cycle on single sandboxes.
