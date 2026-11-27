---
icon: Bot
title: Run Claude Code in a cloud sandbox
description: Run Claude Code headless in a Platinum sandbox, one microVM per task, with the Anthropic API key held outside the VM.
---

Run Claude Code in a Platinum sandbox so every task gets its own microVM. The agent installs packages, runs tests, and edits files there, not on your machine. For a sandbox you use as your development machine, see [Develop inside a sandbox](dev-sandbox.md).

## Store the API key outside the sandbox

Store your Anthropic key as an organization [secret](secrets.md). The egress proxy writes it into the `x-api-key` header of requests to `api.anthropic.com`. The sandbox never holds the value, so code the agent runs cannot print it.

```bash
printf '%s' "$ANTHROPIC_API_KEY" | pt secret create anthropic --allow api.anthropic.com --header x-api-key
```

![Claude Code sends the placeholder key unused. The egress proxy writes the stored secret into x-api-key, only for api.anthropic.com. The sandbox never holds the key.](/docs-media/claude-code/key-route.svg)

## Create a sandbox

Attach the secret. Claude Code needs a key to start, so set `ANTHROPIC_API_KEY=unused`. The proxy overwrites the header on every request.

```bash
SBX=$(pt sandbox create -t pt-base --name claude-task --secret anthropic --env ANTHROPIC_API_KEY=unused --cpu 2 --ram 4096 --disk 10 -q)
```

## Install Claude Code

`pt-base` is Debian 13 with Python and no Node. The install takes a few minutes, and `pt sandbox exec` waits about 85 seconds at most. Run it as a [managed process](processes.md):

```bash
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh -c \"apt-get update && apt-get install -y --no-install-recommends curl git nodejs npm && npm install -g @anthropic-ai/claude-code > /root/install.log 2>&1\""}'
```

Then check that the agent reaches the API through the proxy:

```bash
pt sandbox exec $SBX --timeout 80 'IS_SANDBOX=1 claude -p "Reply with OK"'
```

To skip the install on every task, build it into a [template](templates.md) once, as in [Build the template](dev-sandbox.md#build-the-template).

## Run a task

Copy a task script in and start it as a managed process. It keeps running after your command returns.

```bash
cat > task.sh <<'EOF'
cd /root && git clone https://github.com/your-org/your-repo app && cd app
IS_SANDBOX=1 claude -p "Run the tests and fix the first failure" \
  --dangerously-skip-permissions --output-format json > /root/result.json
EOF
pt sandbox cp task.sh $SBX:/root/task.sh
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh /root/task.sh"}'
```

Claude Code refuses `--dangerously-skip-permissions` as root. `IS_SANDBOX=1` tells it the sandbox is the boundary. You can also [run the agent as a non-root user](dev-sandbox.md#run-the-agent-as-a-non-root-user).

Copy the result out when the process ends:

```bash
pt sandbox cp $SBX:/root/result.json ./result.json
```

## Limit where the agent can connect

Allow only the hosts the task needs. The secret's host stays reachable.

```bash
pt sandbox network $SBX --allow-out 'github.com,*.github.com,registry.npmjs.org' --deny-out all
```

See [Allow only some destinations](networking.md#allow-only-some-destinations).

## Pause it, keep the session

Stop the sandbox while the agent waits for review. The stop saves memory and running processes when it can.

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
```

`restore: "memory"` means the same processes continue. `"disk_only"` means the files survived and the agent restarts. A stopped sandbox bills disk only. See [Stop and start](sandboxes.md#stop-and-start).

## Run attempts in parallel

Fork a configured sandbox to try two approaches at once. The fork copies the disk and boots fresh: Claude Code is installed, but no process carries over. The secret does not carry over either, so bind it to the fork:

```bash
pt sandbox fork $SBX
pt secret bind anthropic --sandbox <fork-id> --alias anthropic
```

See [Clone or fork a sandbox](snapshots.md#clone-or-fork-a-sandbox).

## See also

- [Run Codex in a cloud sandbox](codex.md)
- [Secrets](secrets.md) and [Networking](networking.md)
- [Run Docker in a sandbox](docker.md): let the agent build and run containers
- [Claude Code remote](/blog/claude-code-remote): SSH in from any device, with a tmux session that survives a stop
