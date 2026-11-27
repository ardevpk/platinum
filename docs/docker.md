---
icon: Container
title: Run Docker in a sandbox
description: Run Docker and Compose in a Platinum sandbox, with a real dockerd in its own microVM, no --privileged, and no host socket.
---

Each Platinum sandbox is a microVM with its own kernel, so `dockerd` runs in it as on any VM. There is no privileged container, no mounted host socket, and nothing shared with other sandboxes. A stop keeps your containers running.

![One microVM per sandbox. The sandbox boots its own kernel and runs dockerd, and its containers keep running through a stop.](/docs-media/docker/docker-in-a-sandbox.svg)

## Install Docker

`pt-base` is Debian 13. Install Docker and Compose from Debian as a [managed process](processes.md). It takes about a minute:

```bash
SBX=$(pt sandbox create -t pt-base --cpu 2 --ram 2048 --disk 10 -q)
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh -c \"apt-get update && apt-get install -y docker.io docker-compose > /root/install.log 2>&1\""}'
```

To skip the install on every sandbox, build it into a [template](templates.md) once.

## Start the daemon

Run `dockerd` as a managed process so it keeps running after the request returns:

```bash
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "dockerd"}'
pt sandbox exec $SBX 'docker run --rm hello-world'
```

On `pt-base`, Docker uses the `overlay2` storage driver and cgroup v2.

## Run a Compose stack

Copy a Compose file in and bring it up. This one runs Redis and a container that increments a counter in it every second:

```yaml
services:
  redis:
    image: redis:7-alpine
  counter:
    image: redis:7-alpine
    command: sh -c 'while true; do redis-cli -h redis incr hits > /dev/null; sleep 1; done'
    depends_on: [redis]
```

```bash
pt sandbox exec $SBX 'mkdir -p /root/app'
pt sandbox cp compose.yaml $SBX:/root/app/compose.yaml
pt sandbox exec $SBX --timeout 80 'cd /root/app && docker compose up -d'
pt sandbox exec $SBX 'cd /root/app && docker compose exec -T redis redis-cli get hits'
```

## Stop it and keep the containers running

When a stop saves memory, `dockerd` and every container pick up where they left off at the next start:

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
pt sandbox exec $SBX 'cd /root/app && docker compose ps'
```

The counter keeps counting from where it was. A stopped sandbox bills disk only.

| After | Containers | Images and volumes |
|---|---|---|
| A stop with `restore: "memory"` | Still running | Kept |
| A stop with `restore: "disk_only"` | Stopped: start `dockerd` and `docker compose up -d` again | Kept |
| A [fork](snapshots.md#clone-or-fork-a-sandbox) | Not running: the fork boots fresh from a copy of the disk | Copied |

[Stop and start](sandboxes.md#stop-and-start) lists when a stop saves only the disk.

## Compare the ways to run Docker

| Setup | What the containers can reach |
|---|---|
| Docker in Docker with `--privileged` | Nearly every capability of the host, whose kernel they share |
| A mounted `/var/run/docker.sock` | The host's own Docker daemon, and so every container on the host |
| Docker in a Platinum sandbox | Only the sandbox: its own kernel, its own `dockerd` |

## See also

- [Managed processes](processes.md): keep `dockerd` and other servers running
- [Templates](templates.md): bake Docker into an image once
- [Networking](networking.md): expose a container's port with a preview URL
- [Run Claude Code in a cloud sandbox](claude-code.md): a coding agent that can build and run containers
