---
title: "E2B alternatives for persistent agent sandboxes"
sidebarTitle: "E2B alternatives"
description: "Compare E2B alternatives for AI agent code execution: Platinum for persistent microVMs and shared volumes, or Modal for sandboxes alongside Modal workloads."
---

Platinum and Modal are E2B alternatives for running AI agent code. Choose Platinum for persistent microVM workspaces with versioned volumes. Choose Modal when your application already uses Modal Images and Volumes.

Stay on E2B for a stateful code interpreter, or for forks that keep loaded variables. Choose by the state your agent needs between turns, not by the word “persistent” alone.

## Compare the execution and state model

| Requirement | Platinum | E2B | Modal Sandboxes |
|---|---|---|---|
| Isolate agent code | An isolated [microVM](/docs/sandboxes) per sandbox | A Linux VM per sandbox ([docs](https://e2b.dev/docs), checked November 2026) | Choose a gVisor or VM runtime ([docs](https://modal.com/docs/guide/sandbox), checked November 2026) |
| Keep a workspace between turns | Persistent by default; stop/start returns to the same sandbox, subject to [retention timers](/docs/sandboxes#retention) | Pause preserves filesystem and memory; paused sandboxes remain until killed ([docs](https://e2b.dev/docs), checked November 2026) | Default lifetime is 5 minutes; configurable up to 24 hours per sandbox ([docs](https://modal.com/docs/guide/sandbox), checked November 2026) |
| Share durable files | [Versioned volumes](/docs/volumes) mount into many sandboxes; each mount commits changes and pulls others' commits | Volumes outlive sandboxes; currently private beta ([docs](https://docs.e2b.dev/volumes.md), checked November 2026) | Sandboxes accept the named Images and Volumes used by Modal Functions ([docs](https://modal.com/docs/guide/sandbox), checked November 2026) |
| Keep interpreter variables | [Code execution is stateless](/docs/migrate-from-e2b); save results to files | Code Interpreter keeps variables between calls and returns rich results such as charts ([docs](https://e2b.dev/docs), checked November 2026) | Interpreter-variable persistence is not established by the cited [Sandboxes guide](https://modal.com/docs/guide/sandbox) (checked November 2026) |

## Pick Platinum for persistent workspaces

Pick Platinum when an agent needs its own persistent microVM, plus files shared across several sandboxes. A [volume](/docs/volumes) outlives the sandbox that used it. Each mount is a private working copy, not a live shared filesystem. Commit to publish changes, and pull to receive other sandboxes' commits.

Returning to the same agent and branching its workspace are different operations:

| Operation | Platinum behavior |
|---|---|
| Stop, then start | Keeps memory where supported. `memory_saved` and `restore` tell a memory restore from a disk-only start. |
| Clone | Creates a new sandbox from a disk snapshot. |
| Fork | Takes a disk snapshot and clones it in one call. The parent keeps running. |
| Clone or fork with volumes mounted | Fails with `volume_busy`. Detach volumes first, then attach them to the child. |

A Platinum fork cold-boots from disk. It does not copy running processes or memory, so it is not a copy of an in-memory interpreter session. See [snapshots](/docs/snapshots) and [what a stop saved](/docs/sandboxes#what-a-stop-saved).

## Plan the E2B migration

Platinum is not a drop-in replacement for the E2B SDK. Use the [E2B migration guide](/docs/migrate-from-e2b) to map calls and behavior. Test reconnects, process output, and file handoffs with a representative agent session before you switch.

| Existing assumption | Change for Platinum |
|---|---|
| Connecting resumes the workspace | `connect()` returns a handle. Call `start()` or `resume()`. |
| Code calls share Python variables | `runCode()` is stateless and returns text. Keep state in files or a long-running process. |
| Command callbacks stream output | Stream with [managed processes](/docs/processes), not buffered `exec`. |
| Fork includes attached data | Sandbox disk snapshots and volume history are separate. |

## When to pick E2B

Keep E2B when your existing Code Interpreter behavior matters more than the workspace model. Its [Code Interpreter SDK](https://e2b.dev/docs) keeps variables between calls and returns rich results such as charts (checked November 2026). Platinum's code execution is stateless and text-only.

Keep E2B when you need to branch loaded variables and running processes. Its [fork operation](https://docs.e2b.dev/sandbox/fork.md) captures filesystem and memory, unlike Platinum’s disk-only fork (checked November 2026). The original pauses during capture and active connections drop, so reconnect clients afterward.

E2B also documents [pause with both memory and filesystem preserved](https://e2b.dev/docs) (checked November 2026). Do not switch only to get persistence. Compare the pause, fork, and shared-file behavior your agent needs.

## When to pick Modal

Pick Modal when reusing Modal Images and Volumes is the deciding requirement. Its [Sandboxes guide](https://modal.com/docs/guide/sandbox) shows those resources shared with Modal Functions, and offers both gVisor and VM runtimes (checked November 2026).

Plan around Modal's [24-hour maximum sandbox lifetime](https://modal.com/docs/guide/sandbox) (checked November 2026). Modal recommends filesystem snapshots and a new sandbox for work that must continue beyond that limit.
