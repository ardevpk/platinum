---
title: Google ADK
icon: Bot
description: Give a Google ADK agent tools that run shell commands, Python code, and file operations in a Platinum sandbox.
---

Give a Google Agent Development Kit (ADK) agent a Platinum sandbox to work in. Its shell, Python, and file tools run in a microVM. The model and the agent loop stay in your process.

![An ADK agent in your process holds the PlatinumPlugin's tools. Its function calls reach those tools, which run in a Platinum microVM created on the first tool call and deleted when the runner closes.](/docs-media/adk/flow.svg)

## Install

The integration is an extra of the Python SDK. It needs Python 3.11 or later and `google-adk` 2.14 or a later 2.x.

```bash
pip install 'platinum-sdk[adk]'
```

## Configure

The plugin reads `PT_TOKEN` and `PT_API_URL`. `PT_API_URL` defaults to `https://api.platinum.dev`.

```bash
export PT_TOKEN=pt_live_…
```

## Run an agent in a sandbox

Give the agent the plugin's tools. Register the plugin with the app, so closing the runner deletes the sandbox.

```python
from google.adk.agents import Agent
from google.adk.apps import App
from platinum.adk import PlatinumPlugin

plugin = PlatinumPlugin(cpu=2, ram_mb=2048)

root_agent = Agent(
    model="gemini-flash-latest",
    name="sandbox_agent",
    instruction="Run code and shell commands in the Platinum sandbox.",
    tools=plugin.get_tools(),
)
app = App(name="sandbox_app", root_agent=root_agent, plugins=[plugin])
```

The first tool call creates the sandbox, and every tool shares it. Without `plugins=[plugin]`, call `await plugin.close()` when the work is done.

| Tool | What it does |
|---|---|
| `execute_command_in_platinum` | Runs a bash command, with optional `cwd` and `timeout` |
| `execute_code_in_platinum` | Runs a Python 3 program, with optional `argv` and `timeout` |
| `write_file_to_platinum` | Creates or overwrites a text file and its parent directories |
| `read_file_from_platinum` | Reads a text file. A long file is cut, and its size is returned |
| `list_files_in_platinum` | Lists a directory: name, type, and size of each entry |
| `delete_platinum_sandbox` | Deletes the sandbox. The next call starts a new one |

## Use ADK's environment tools

`PlatinumEnvironment` implements ADK's `BaseEnvironment`. ADK's own `EnvironmentToolset` (`Execute`, `ReadFile`, `EditFile`, `WriteFile`) then runs in a sandbox. The runner closes the toolset, which deletes the sandbox.

```python
from google.adk.tools.environment import EnvironmentToolset
from platinum.adk import PlatinumEnvironment

root_agent = Agent(
    model="gemini-flash-latest",
    name="coding_agent",
    instruction="Write and run code in the environment.",
    tools=[EnvironmentToolset(environment=PlatinumEnvironment(cpu=2, ram_mb=2048))],
)
```

## Options

Build a template with the tools your agent needs once, then pass its name. Attach org secrets the same way.

```python
from platinum import Platinum, Template

Template.from_image("python:3.12-slim").apt_install(["git", "curl", "nodejs", "npm"]).build(Platinum(), "agent-tools")

plugin = PlatinumPlugin(template="agent-tools", create_options={"secrets": ["search-api"]})
```

| Option | What it does |
|---|---|
| `cpu`, `ram_mb` | Size of the sandbox |
| `template` | The [template](../templates.md) to boot. The default, `pt-base`, has Python 3.12 but no git, curl, or Node |
| `create_options={"secrets": [...]}` | Attaches org [secrets](../secrets.md). Platinum adds each one to requests to its allowed hosts, so the agent uses the key without seeing it |
| `sandbox_id` | Attaches to an existing sandbox and starts it if stopped. Closing leaves it running, and `delete_platinum_sandbox` refuses to delete it |

## What is supported

| Behaviour | Detail |
|---|---|
| Working directory | `/workspace`, created on first use. Relative paths resolve against it |
| Long commands | A timeout up to 80 s is one request. Longer ones run as a [managed process](../processes.md) |
| Timeouts | Default 300 s. A timed-out command returns `timed_out`, exit code 124, and the output so far |
| Failures | Returned to the model as `{"status": "error", "error": ...}`. The run continues |
| Files | Large files move in parts of 16 MiB less 4 KiB |

## See also

- [Python SDK](python.md)
- [OpenAI Agents SDK](openai-agents.md), [LangChain Deep Agents](deepagents.md), and [Pydantic AI](pydantic-ai.md)
- [Templates](../templates.md) and [Secrets](../secrets.md)
