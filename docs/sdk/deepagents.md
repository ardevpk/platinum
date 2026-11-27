---
title: LangChain Deep Agents
icon: Bot
description: Run a LangChain Deep Agents agent with its file and shell tools in a Platinum sandbox, through a backend in the Python SDK.
---

Give a LangChain Deep Agents agent a Platinum sandbox as its backend. Its `execute`, `ls`, `read_file`, `write_file`, `edit_file`, `glob`, and `grep` tools run in a microVM. The model and the agent loop stay in your process.

![A Deep Agents agent created with create_deep_agent runs in your process with your model. Its tool calls go to the PlatinumSandbox backend, which runs the file and shell tools in a Platinum microVM.](/docs-media/deepagents/flow.svg)

## Install

The backend is an extra of the Python SDK. It needs Python 3.11 or later and `deepagents` 0.7.

```bash
pip install 'platinum-sdk[deepagents]'
```

## Configure

The backend reads `PT_TOKEN` and `PT_API_URL`. `PT_API_URL` defaults to `https://api.platinum.dev`.

```bash
export PT_TOKEN=pt_live_…
```

## Run an agent in a sandbox

Create the backend and pass it to `create_deep_agent`. Leaving the `with` block deletes the sandbox.

```python
from deepagents import create_deep_agent
from platinum.deepagents import PlatinumSandbox

with PlatinumSandbox.create(cpu=2, ram_mb=2048) as backend:
    agent = create_deep_agent(model="anthropic:claude-sonnet-5-5", backend=backend)
    agent.invoke({"messages": [{"role": "user", "content": "Write hello.py and run it."}]})
```

To use a sandbox you already have, wrap it with `PlatinumSandbox(sandbox=sbx)`, or attach by id with `PlatinumSandbox.connect(sandbox_id)`. Neither deletes it when you are done. `backend.delete_sandbox()` does.

## Options

Build a template with the tools your agent needs once, then pass its name. Attach org secrets the same way.

```python
from platinum import Platinum, Template

Template.from_image("python:3.12-slim").apt_install(["git", "curl", "nodejs", "npm"]).build(Platinum(), "agent-tools")

with PlatinumSandbox.create(template="agent-tools", secrets=["search-api"]) as backend:
    ...
```

| Option | What it does |
|---|---|
| `cpu`, `ram_mb` | Size of the sandbox |
| `template` | The [template](../templates.md) to boot. The default, `pt-base`, has Python 3.12 but no git, curl, or Node |
| `secrets` | Attaches org [secrets](../secrets.md). Platinum adds each one to requests to its allowed hosts, so the agent's tools use the key without seeing it |
| `workdir` | The working directory for commands |
| `max_output_bytes` | Where command output is cut. Default 1 MiB |

## What is supported

| Behaviour | Detail |
|---|---|
| Shell | `bash -c` in the working directory |
| Timeout | Default 30 minutes. A timed-out command returns exit code 124 and the output so far |
| Long commands | A timeout up to 80 s is one request. Longer ones run as a [managed process](../processes.md) |
| Output | stdout, then stderr, cut at `max_output_bytes` |
| Files | `upload_files` and `download_files` move large files in parts |
| A stopped sandbox | Started again on the next call |

## See also

- [Python SDK](python.md)
- [OpenAI Agents SDK](openai-agents.md), [Pydantic AI](pydantic-ai.md), and [Google ADK](adk.md)
- [Templates](../templates.md) and [Secrets](../secrets.md)
