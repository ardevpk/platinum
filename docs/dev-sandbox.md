---
icon: Terminal
title: Develop inside a sandbox
description: Turn a sandbox into a persistent development machine, with a coding agent inside it that can spawn its own child sandboxes.
---

Use a sandbox as your development machine. Keep a repository, a shell, and a coding agent inside it, and reach them from any device. The disk survives a stop, and the agent can spawn child sandboxes for heavy work.

Here the agent lives inside the sandbox. To drive Platinum from an agent on your laptop, see [AI agents](agents.md).

## Build the template

Do this once. Templates are private to the organization that built them, so `-t debian-dev` returns "template not found" until you build it.

The template has `tmux` (for [Tabs](#open-terminals-in-tabs)), git, Python, Node, and Claude Code:

```bash
pt api POST /v1/templates/from-spec -d '{
  "name": "debian-dev",
  "base_image": "docker.io/library/debian:12",
  "default_cpu": 2, "default_ram_mb": 6144, "default_disk_gb": 20,
  "size_mb": 5120,
  "steps": [{"op": "run", "cmd": "export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y --no-install-recommends tmux git curl ca-certificates less nano ripgrep openssh-client python3 nodejs npm && (npm install -g @anthropic-ai/claude-code || true) && apt-get clean && rm -rf /var/lib/apt/lists/*"}]
}'
```

The build takes a few minutes on a cold base image. Watch `pt template list`, and create nothing until the template is `ready`. Edit the steps to add what your work needs. Keep `tmux` if you want Tabs.

## Create the sandbox

A coding agent plus a toolchain needs headroom:

```bash
pt sandbox create -t debian-dev --cpu 2 --ram 6144 --disk 20 --name dev
```

Size the disk for build output. A full disk breaks the terminal server, not only the build. You can [grow the disk](#grow-the-disk) later.

## Grow the disk

Disk can grow at any time. It never shrinks. A running sandbox grows in place, and its processes and terminals keep running:

```bash
pt sandbox resize <id> --disk 35
```

`df -h /` shows the new size within a second. A template built before October 2026 needs `resize2fs` (e2fsprogs) in its image to grow while running. Without it, stop the sandbox first. The resize then cold-boots it, which ends its processes and keeps its files.

## Run the agent as a non-root user

Claude Code refuses `--dangerously-skip-permissions` as root, so create a normal user. `debian-dev` has no `sudo`, so install it first:

```bash
apt-get update && apt-get install -y --no-install-recommends sudo
useradd -m -s /bin/bash dev
usermod -aG sudo dev
echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev
```

Move the repository and the agent's credentials and memory into that user's home, then own every file:

```bash
chown -R dev:dev /home/dev
```

Root can also run the agent with `IS_SANDBOX=1`, which tells Claude Code the sandbox is the boundary. Prefer the non-root user.

## Fix the login shell

Terminals open a login shell. It reads `~/.bash_profile` or `~/.profile`, and reads `~/.bashrc` only if one of them sources it. Root's terminal has neither file, so anything only in `.bashrc` never loads:

```bash
printf '[ -f ~/.bashrc ] && . ~/.bashrc\n' > ~/.bash_profile
```

## Open terminals in Tabs

Open `https://www.platinum.dev/tabs?id=<sandbox-id>`. Each tab is a tmux session inside the sandbox, so terminals survive a browser close, a reload, and a device switch. Close a tab with ✕ to end its session.

> **Warning:** Set `window-size manual` per window, never globally. A global setting crashes tmux 3.3a when a second session starts, which kills every terminal at once.

```bash
tmux set -gu window-size                      # clear a global setting
tmux set -w window-size manual                # scope it to the window
```

## Give the agent its own key

Mint a [sandbox-scoped key](api-keys.md#scope-a-key-to-one-sandbox). It can drive this sandbox and its children, and nothing else in your organization.

```bash
pt key create --name agent --scope "sandbox:sbx_01K…"
```

Put it in the sandbox. A sandbox never mints its own key.

```bash
cat > /etc/pt-agent.env <<'EOS'
export PLATINUM_API_KEY="pt_live_…"
export PT_API_URL="https://api.platinum.dev"
EOS
```

Source that file from every shell, so the agent gets the key whichever user it runs as.

## Spawn children for heavy work

The agent runs a build, a migration, or a load test in a child sandbox instead of its own:

```bash
pt sandbox create -t debian-dev --cpu 2 --ram 6144 --disk 20 --no-wait
pt sandbox list --parent <this-sandbox-id>
pt sandbox exec <child-id> -- bash -lc 'cargo check'
pt sandbox rm <child-id>
```

With a scoped key, new sandboxes are parented to the scoped sandbox automatically, so `create` needs no `--parent`. Children run concurrently.

Children are siblings, not a tree. A child holding the same key creates siblings of itself, because the scope covers one level. Use children for parallel work pools, not recursive agent hierarchies.

## Delete children safely

> **Warning:** `pt sandbox children <id> -o json` prints each child's `parent_id`. A loop that greps sandbox ids out of that output matches the parent too, and deletes the sandbox you work in.

Take ids from the `id` field only:

```bash
pt sandbox children <id> -o json \
  | python3 -c 'import sys,json;[print(x["id"]) for x in json.load(sys.stdin)]'
```

A sandbox-scoped key gets 403 `cannot_delete_scope_root` if it tries to delete its own sandbox. A full-access key does not. Delete children before the parent: a parent with live children returns 409 and names them.

## Back up before you experiment

Check that a backup exists before risky work:

```bash
pt sandbox get <id> -o json | grep -i backup
```

A restore loses everything written after the last backup. Take one with `pt sandbox backup <id>` before a migration or a large refactor.

## See also

- [Sandboxes](sandboxes.md): lifecycle, parent and child sandboxes
- [API keys](api-keys.md): scope a key to one sandbox
- [Claude Code remote](/blog/claude-code-remote): SSH and tmux into a sandbox that keeps the session through a stop
- [Run Claude Code](claude-code.md) or [Codex](codex.md) in a cloud sandbox: one headless agent per task
