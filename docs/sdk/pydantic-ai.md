---
title: Pydantic AI
icon: Bot
description: Give a Pydantic AI agent a Platinum sandbox as its workspace, so the harness's Coder, Shell and FileSystem tools run in a microVM.
---

Give a Pydantic AI agent a Platinum sandbox as its workspace. Tools that use `ctx.workspace`, such as the Pydantic AI Harness's `Coder`, `Shell`, and `FileSystem`, run commands and file operations in a microVM. The model and the agent loop stay in your process.

![A Pydantic AI Agent with the PlatinumSandbox capability runs in your process. Its tool calls reach the workspace, which runs commands and file operations in a Platinum microVM created on the first workspace call.](/docs-media/pydantic-ai/flow.svg)

## Install

The backend is an extra of the Python SDK. It needs Python 3.11 or later and `pydantic-ai` 2.71 or a later 2.x.

```bash
pip install 'platinum-sdk[pydantic-ai]' 'pydantic-ai-harness[coder]'
```

## Configure

The capability reads `PT_TOKEN` and `PT_API_URL`. `PT_API_URL` defaults to `https://api.platinum.dev`.

```bash
export PT_TOKEN=pt_live_…
```

## Run an agent in a sandbox

Add `PlatinumSandbox` to the agent's capabilities, next to the tools that use a workspace.

```python
from pydantic_ai import Agent
from pydantic_ai_harness.coder import Coder
from platinum.pydantic_ai import PlatinumSandbox

sandbox = PlatinumSandbox(cpu=2, ram_mb=2048)
agent = Agent("anthropic:claude-sonnet-5-5", capabilities=[sandbox, Coder()])
result = await agent.run("Write hello.py and run it.")
await sandbox.destroy(result.workspace.ref)
```

The run's first workspace operation creates the sandbox. Pydantic AI never deletes a workspace, so call `destroy` when the work is done.

## Continue in the same sandbox

Pass the message history, or `workspace=result.workspace.ref`, to a later run. It attaches to the same sandbox and starts it if it was stopped.

## Options

Build a template with the tools your agent needs once, then pass its name. Attach org secrets the same way.

```python
from platinum import Platinum, Template

Template.from_image("python:3.12-slim").apt_install(["git", "curl", "nodejs", "npm"]).build(Platinum(), "agent-tools")

sandbox = PlatinumSandbox(template="agent-tools", create_options={"secrets": ["search-api"]})
```

| Option | What it does |
|---|---|
| `cpu`, `ram_mb` | Size of the sandbox |
| `template` | The [template](../templates.md) to boot. The default, `pt-base`, has Python 3.12 but no git, curl, or Node |
| `create_options={"secrets": [...]}` | Attaches org [secrets](../secrets.md). Platinum adds each one to requests to its allowed hosts, so the agent's tools use the key without seeing it |

## What is supported

| Behaviour | Detail |
|---|---|
| Working directory | `/workspace`, created on first use |
| Long commands | A timeout up to 80 s is one request. Longer ones, or none, run as a [managed process](../processes.md) |
| Timeouts | `WorkspaceTimeoutError`, with the output printed so far |
| Cancelling | A cancelled command is stopped in the sandbox |
| Files | The builtin file errors (`FileNotFoundError`, `IsADirectoryError`, ...). Large files move in parts |

## See also

- [Python SDK](python.md)
- [OpenAI Agents SDK](openai-agents.md), [LangChain Deep Agents](deepagents.md), and [Google ADK](adk.md)
- [Templates](../templates.md) and [Secrets](../secrets.md)
