---
icon: Bot
title: Run Codex in a cloud sandbox
description: Run the Codex CLI headless in a Platinum sandbox, one microVM per task, with the OpenAI API key held outside the VM.
---

Run the Codex CLI in a Platinum sandbox so every task gets its own microVM. Codex edits, builds, and tests there with no approval prompts, because the VM is the boundary.

## Store the API key outside the sandbox

Store your OpenAI key as an organization [secret](secrets.md). The egress proxy writes `Authorization: Bearer …` into requests to `api.openai.com`. The sandbox never holds the key.

```bash
printf 'Bearer %s' "$OPENAI_API_KEY" | pt secret create openai --allow api.openai.com --header authorization
```

![Codex sends the placeholder key unused. The egress proxy writes the stored secret into the authorization header, only for api.openai.com, and refuses WebSocket upgrades there. The sandbox never holds the key.](/docs-media/codex/key-route.svg)

## Create a sandbox

Attach the secret. Codex reads `CODEX_API_KEY` at startup, so set it to `unused`. The proxy overwrites the header on every request.

```bash
SBX=$(pt sandbox create -t pt-base --name codex-task --secret openai --env CODEX_API_KEY=unused --cpu 2 --ram 4096 --disk 10 -q)
```

## Install Codex

`pt-base` is Debian 13 with Python and no Node. The install takes a few minutes, and `pt sandbox exec` waits about 85 seconds at most. Run it as a [managed process](processes.md):

```bash
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh -c \"apt-get update && apt-get install -y --no-install-recommends curl git nodejs npm && npm install -g @openai/codex > /root/install.log 2>&1\""}'
```

## Use HTTPS, not WebSocket

The proxy refuses WebSocket upgrades to a host it writes a secret for. Codex tries a WebSocket first and falls back to HTTPS after about 8 seconds. Point it at HTTPS from the start, then check the route:

```bash
cat > config.toml <<'EOF'
model_provider = "openai-https"

[model_providers.openai-https]
name = "OpenAI over HTTPS"
base_url = "https://api.openai.com/v1"
env_key = "CODEX_API_KEY"
wire_api = "responses"
supports_websockets = false
EOF
pt sandbox exec $SBX 'mkdir -p /root/.codex'
pt sandbox cp config.toml $SBX:/root/.codex/config.toml
pt sandbox exec $SBX --timeout 80 'codex exec --skip-git-repo-check "Reply with OK"'
```

To skip the install and config on every task, build them into a [template](templates.md) once.

## Run a task

Copy a task script in and start it as a managed process:

```bash
cat > task.sh <<'EOF'
cd /root && git clone https://github.com/your-org/your-repo app && cd app
codex exec --dangerously-bypass-approvals-and-sandbox --json \
  -o /root/last-message.txt "Run the tests and fix the first failure" > /root/events.jsonl
EOF
pt sandbox cp task.sh $SBX:/root/task.sh
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh /root/task.sh"}'
```

`--dangerously-bypass-approvals-and-sandbox` turns off Codex's own sandbox and prompts. Codex documents it for environments sandboxed from outside, which a microVM is. `--json` streams events. `-o` writes the final message.

Copy the result out when the process ends:

```bash
pt sandbox cp $SBX:/root/last-message.txt ./last-message.txt
```

## Limit where the agent can connect

Allow only the hosts the task needs. The secret's host stays reachable.

```bash
pt sandbox network $SBX --allow-out 'github.com,*.github.com,registry.npmjs.org' --deny-out all
```

See [Allow only some destinations](networking.md#allow-only-some-destinations).

## Pause it, keep the session

Stop the sandbox while a change waits for review:

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
```

`restore: "memory"` means the same processes continue. `"disk_only"` means the files survived and the task restarts. A stopped sandbox bills disk only. See [Stop and start](sandboxes.md#stop-and-start).

## Run attempts in parallel

Fork a configured sandbox to try two fixes at once. The fork copies the disk and boots fresh. The secret does not carry over, so bind it to the fork:

```bash
pt sandbox fork $SBX
pt secret bind openai --sandbox <fork-id> --alias openai
```

See [Clone or fork a sandbox](snapshots.md#clone-or-fork-a-sandbox).

## See also

- [Run Claude Code in a cloud sandbox](claude-code.md)
- [Develop inside a sandbox](dev-sandbox.md)
- [Secrets](secrets.md) and [Networking](networking.md)
