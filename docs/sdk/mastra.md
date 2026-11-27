---
title: Mastra
icon: Bot
description: Run a Mastra agent's workspace tools, commands, and files in a Platinum sandbox with the @platinum-dev/mastra provider.
---

Give a Mastra agent a Platinum sandbox as its workspace sandbox. The workspace tools (`mastra_workspace_execute_command`, the background process tools, `mastra_workspace_read_file`, `mastra_workspace_write_file`, `mastra_workspace_list_files`, and the rest) run in a microVM. The model and the agent loop stay in your process.

![A Mastra agent and its Workspace run in your process with your model. The workspace tools call PlatinumSandbox, which runs commands, background processes and file operations in a Platinum microVM over the Platinum API. start() creates the microVM, stop() keeps it and destroy() deletes it.](/docs-media/mastra/flow.svg)

## Install

The provider is its own package. It needs Node 22.13 or later and `@mastra/core` 1.80 or a later 1.x.

```bash
npm install @platinum-dev/mastra @mastra/core
```

## Configure

The provider reads `PT_TOKEN` and `PT_API_URL`. `PT_API_URL` defaults to `https://api.platinum.dev`.

```bash
export PT_TOKEN=pt_live_…
```

## Run an agent in a sandbox

Pass the sandbox and its filesystem to the workspace.

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { PlatinumSandbox } from '@platinum-dev/mastra';

const sandbox = new PlatinumSandbox({ cpu: 2, ramMb: 2048 });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

const agent = new Agent({ id: 'dev-agent', name: 'dev-agent', instructions: 'You are a coding agent.', model: 'openai/gpt-5', workspace });
await agent.generate('Write fib.py, run it and show me the output.');
await workspace.destroy();
```

`sandbox.filesystem` gives the file tools the same disk as the commands. Relative paths resolve against `/workspace`. `workspace.destroy()` deletes the sandbox.

## Options

Boot an image that has the tools your agent needs. Platinum builds it on first use and caches it. Attach org secrets the same way.

```ts
new PlatinumSandbox({ image: { base_image: 'node:22-bookworm-slim' }, secrets: ['search-api'] });
```

| Option | What it does |
|---|---|
| `cpu`, `ramMb` | Size of the sandbox |
| `image` | An image to boot, built on first use. The default template, `pt-base`, has Python 3.12 but no git, curl, or Node |
| `template` | A [template](../templates.md) name, instead of `image` |
| `secrets` | Attaches org [secrets](../secrets.md). Platinum adds each one to requests to its allowed hosts, so the agent uses the key without seeing it |
| `id` | `start()` reattaches to the active sandbox named `mastra-<id>`, or creates it |
| `sandboxId` | Attaches to an existing sandbox. Read `sandbox.sandboxId` after start to keep it |
| `pauseOnStop` | `stop()`, which `Mastra.shutdown()` calls, stops the sandbox by default and the next `start()` resumes it. `false` deletes it instead |
| `volumes` | Mounts Platinum [volumes](../volumes.md) |

## What is supported

| Behaviour | Detail |
|---|---|
| Timeout | Default 5 minutes. A timed-out command returns exit code 124, `timedOut: true`, and the output so far |
| Long commands | A timeout up to 80 s with no output callbacks is one request. Longer, streamed, or aborted ones run as a [managed process](../processes.md) |
| Aborting | An abort kills the process in the sandbox |
| Background processes | `sandbox.processes.spawn()`. `processes.get(pid)` reattaches from another provider instance |
| Ports | `sandbox.networking.getPortUrl(port)` returns a signed [preview URL](../networking.md#use-preview-urls) |
| A stopped sandbox | The next operation starts it. One deleted meanwhile is replaced |
| Checkpoints | Not supported (`checkpointName`, `seedCheckpointName`). `sandbox.snapshot()` takes a disk snapshot |
| `computer`, FUSE `mount()` | Not supported. Use the `volumes` option |

## See also

- [TypeScript SDK](typescript.md)
- [Pydantic AI](pydantic-ai.md) and [LangChain Deep Agents](deepagents.md)
- [Templates](../templates.md) and [Secrets](../secrets.md)
