---
title: OpenAI Agents SDK
icon: Bot
description: Run OpenAI Agents SDK sandbox agents in Platinum sandboxes, with API keys kept out of the VM and a stop that keeps the agent's processes.
---

Run OpenAI Agents SDK `SandboxAgent`s on Platinum. The agent's shell, file, and patch tools run in a microVM. The model calls stay in your process.

![The Runner in your process makes the model calls. Its tool calls go through PlatinumSandboxClient to a Platinum microVM, where the shell, file and patch tools run. HTTPS from those tools passes the egress proxy, which writes org secrets into headers.](/docs-media/openai-agents/flow.svg)

## Install

The provider is an extra of the Python SDK. It needs Python 3.10 or later and `openai-agents` 0.25.

```bash
pip install 'platinum-sdk[openai-agents]'
```

## Configure

The client reads `PT_TOKEN` and `PT_API_URL`. `PT_API_URL` defaults to `https://api.platinum.dev`.

```bash
export PT_TOKEN=pt_live_…
```

## Run an agent in a sandbox

Pass a `PlatinumSandboxClient` in the run config.

```python
from agents import RunConfig, Runner
from agents.sandbox import SandboxAgent, SandboxRunConfig
from platinum.openai_agents import PlatinumSandboxClient, PlatinumSandboxClientOptions

agent = SandboxAgent(name="dev", instructions="Work in the sandbox.")
result = await Runner.run(agent, "Write hello.py and run it.", run_config=RunConfig(
    sandbox=SandboxRunConfig(
        client=PlatinumSandboxClient(),
        options=PlatinumSandboxClientOptions(cpu=2, ram_mb=2048),
    ),
))
```

Each run gets a sandbox, works in `/workspace`, and deletes the sandbox when the run ends.

## Pause an agent and resume it

`pause_on_exit=True` stops the sandbox when the session closes, instead of deleting it. A stop keeps memory and running processes when it can. A stopped sandbox bills disk only. Save the session state, then resume it later, from any process.

```python
client = PlatinumSandboxClient()
session = await client.create(options=PlatinumSandboxClientOptions(pause_on_exit=True))
await session.start()
await session.exec("echo started > state.txt", timeout=30)
payload = client.serialize_session_state(session.state)
await session.aclose()  # stops the sandbox

session = await client.resume(client.deserialize_session_state(payload))
await session.start()   # the same sandbox, started again
```

If the sandbox no longer exists, resume replaces it. The new sandbox gets the workspace back only when you passed a `snapshot` to `client.create`, such as `LocalSnapshotSpec(base_path=...)` from `agents.sandbox`. Without one, it starts empty. See [Stop and start](../sandboxes.md#stop-and-start).

## Options

Build a template with the tools your agent needs once, then pass its name. Attach org secrets the same way.

```python
from platinum import Platinum, Template

Template.from_image("python:3.12-slim").apt_install(["git", "curl", "nodejs", "npm"]).build(Platinum(), "agent-tools")

options = PlatinumSandboxClientOptions(template="agent-tools", secrets=["search-api"])
```

| Option | What it does |
|---|---|
| `cpu`, `ram_mb` | Size of the sandbox |
| `template` | The [template](../templates.md) to boot. The default, `pt-base`, has Python 3.12 but no git, curl, or Node |
| `secrets` | Attaches org [secrets](../secrets.md). Platinum adds each one to requests to its allowed hosts, so code in the sandbox uses the key but never reads it |
| `pause_on_exit` | Stops the sandbox at session close instead of deleting it |

## What is supported

| SDK feature | On Platinum |
|---|---|
| `exec`, with a timeout or none | Yes. Up to 80 s runs as one request. Longer runs as a [managed process](../processes.md) |
| File read and write | Yes |
| `persist_workspace` / `hydrate_workspace` | Yes, as a tar of the workspace |
| Interactive commands (`exec_command` with a TTY, `write_stdin`) | Yes |
| Exposed ports | Yes, as [preview URLs](../networking.md#use-preview-urls) |
| `user=` | Yes, with `runuser` |
| Cloud bucket mounts | No |
| Native snapshot persistence | No. Workspaces persist as a tar |

## See also

- [Python SDK](python.md)
- [LangChain Deep Agents](deepagents.md), [Pydantic AI](pydantic-ai.md), and [Google ADK](adk.md)
- [Templates](../templates.md) and [Secrets](../secrets.md)
- [Run Claude Code in a cloud sandbox](../claude-code.md)
