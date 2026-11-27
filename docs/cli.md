---
icon: SquareTerminal
title: CLI
description: The pt command. Manage sandboxes, templates, volumes, browsers, secrets, and webhooks from your terminal.
---

`pt` is the Platinum CLI. Use it to create sandboxes, build templates, and manage volumes from a terminal, a script, or CI.

```bash
npm install -g @platinum-dev/cli
pt init
pt sandbox create -t pt-base
```

## Authenticate

`pt login` mints an API key in your browser and stores it in your OS keychain. Without a keychain, it uses `~/.config/platinum/credentials`.

| Command | What it does |
|---|---|
| `pt init` | First-run setup. Logs in if needed and prints next steps. |
| `pt login` | Approve in the dashboard and the key returns to the CLI. `--no-browser` pastes a key. `--token pt_live_…` skips the browser. |
| `pt logout` | Remove stored credentials for the current profile. |
| `pt configure --token pt_live_… [--region r]` | Set a key and defaults without prompts. Verifies the key first. |
| `pt whoami` | Show user, org, role, and key source. |

In CI, set the key in the environment. It wins over stored credentials and never touches disk.

```bash
export PLATINUM_API_KEY=pt_live_…
```

For automation, mint a scoped key: `pt key create --name ci --scope sandboxes:read --expires-in 30`. See [API keys](api-keys.md).

## Global flags and environment variables

Every command accepts these flags, before or after the subcommand.

| Flag | Meaning |
|---|---|
| `-o, --output table\|json\|yaml` | Output format (default `table`). |
| `-q, --quiet` | Minimal output. `pt sandbox create -q` prints only the id. |
| `--profile <name>` | Named profile to use. |
| `--api-url <url>` | Override the API base URL. |
| `--no-input` | Never prompt (CI). |
| `--debug` | Log HTTP to stderr. |

| Env var | Meaning |
|---|---|
| `PLATINUM_API_KEY` | API key. Wins over stored credentials. `PT_TOKEN` also works. |
| `PLATINUM_PROFILE` | Profile to use. |
| `PLATINUM_API_URL` | API base URL. `PT_API_URL` also works. |
| `PLATINUM_OUTPUT` | Default output format. |
| `PLATINUM_REGION` | Default region. |
| `PLATINUM_WEB_URL` | Dashboard origin for `pt login` and `pt open`. Default: the API URL without its `api` label. |

Precedence: **flag > env > profile > default**. Tables honor `NO_COLOR`.

### Switch profiles

Profiles live in `~/.config/platinum/config.toml`. Each profile has its own org-scoped API key, so use one profile per org.

| Command | What it does |
|---|---|
| `pt config get` | Resolved settings for the current profile. |
| `pt config list` | List profiles. The default is marked. |
| `pt config use <profile>` | Switch the default profile. |
| `pt config set <key> <value>` | Set `url` \| `web` \| `region` \| `output` for the profile. |

```bash
pt login --profile staging --api-url https://api.staging.example.com
pt config use staging
```

## Manage sandboxes

See [Sandboxes](sandboxes.md), [Exec](exec.md), [Filesystem](filesystem.md), [Snapshots](snapshots.md), and [Networking](networking.md).

### Create, inspect, and control

| Command | What it does |
|---|---|
| `pt sandbox create [-t tpl] [--name n] [--cpu N] [--ram MB] [--disk GB] [--region r] [--env K=V,K2=V2] [-v NAME:/mount] [--no-wait] [--timeout s]` | Create and wait until `running` (default timeout 120 s). Without `-t`, picks a ready template in your org, `pt-base` first. `-v` mounts a [volume](#manage-volumes). |
| `pt sandbox list [--state s] [--parent id] [--limit n]` | List sandboxes (default 50). `ls` works too. `--parent` lists one sandbox's children. |
| `pt sandbox children <id>` | List a sandbox's child sandboxes. |
| `pt sandbox get <id>` | Show one sandbox. |
| `pt sandbox rename <id> <name>` | Rename a sandbox. `--clear` removes the name. |
| `pt sandbox wait <id> [--state s] [--timeout sec]` | Block until a state (default `running`, 120 s). Stops early on a failure state. |
| `pt sandbox metrics <id>` | Live CPU, memory, and disk. |
| `pt sandbox events <id> [--limit N] [--before id]` | What happened to the sandbox, newest first: failed starts, retries, disk pressure. |
| `pt sandbox resize <id> [--cpu N] [--ram MB] [--disk GB]` | Resize a stopped sandbox, or grow a running sandbox's disk in place. |
| `pt sandbox stop\|start\|pause\|resume <id>` | Lifecycle transitions. |
| `pt sandbox archive <id>` | Archive a stopped sandbox to cold storage. `start` restores it. |
| `pt sandbox rm <id>` | Delete. `delete` works too. |
| `pt regions` | List the regions your organization can use, the valid `--region` values. |

### Run commands and move files

| Command | What it does |
|---|---|
| `pt sandbox exec <id> '<cmd>'` | Run a command and wait (default timeout 30 s). Exits with the command's exit code. Start a process with `setsid` to keep it alive after `exec` returns. |
| `pt sandbox run-code <id> '<code>' [--lang python] [--file f]` | Run a snippet. `--lang` is `python` (default), `node`, `bash`, or `sh`. Reads `--file` or stdin when no code is given. |
| `pt sandbox ssh <id>` | Open an interactive shell. `shell` works too. It runs over the API: no port 22, no SSH keys. Pipe stdin to script it. |
| `pt sandbox cp ./local <id>:/path` | Copy a file in. Copy out with `pt sandbox cp <id>:/path ./local`. |
| `pt sandbox fs ls\|read\|write\|rm\|mkdir\|stat <id> <path>` | Filesystem operations. `write` reads stdin or `--from <file>`. `rm -r` recurses. |
| `pt sandbox fs find <id> <glob> [--path p] [--max n]` | Find files by name glob. |
| `pt sandbox fs grep <id> <pattern> [--path p] [--max n]` | Search file contents. Prints `file:line:content` per match. |
| `pt sandbox fs replace <id> <find> <replace> [--path p] [--glob g]` | Regex find and replace across files. |
| `pt sandbox fs watch <id> [path] [--interval ms] [--max-seconds s]` | Stream file-change events. Ends after `--max-seconds` (default 300). |
| `pt sandbox expose <id> <port>` | Expose a port and print its preview URL. The URL is signed unless the port is public. |
| `pt sandbox expose <id> <port> --tcp [--proxy-protocol]` | Expose a raw TCP port and print its public `host:port`. Always public. `--proxy-protocol` sends a PROXY v1 line with the client address. |
| `pt sandbox unexpose <id> <port>` | Remove a port exposure and every token minted for it. |
| `pt sandbox revoke <id> <token> [--reason r]` | Revoke one preview token. The exposure stays up. |
| `pt sandbox network <id> [--allow-out a,b] [--deny-out c,d] [--no-internet] [--show]` | Set the outbound policy by IP, CIDR, or hostname. `--deny-out all` blocks every destination not in `--allow-out`. `--show` prints the policy. |
| `pt sandbox egress <id> --mode allow\|deny [--cidrs c1,c2]` | Set the outbound policy by CIDR. `allow` blocks the listed CIDRs. `deny` allows only them. |
| `pt sandbox egress-clear <id>` | Clear the egress policy and allow all outbound. |
| `pt sandbox open <id> [port]` | Open a port URL in the browser. Exposes the port first when you give one. |

### Snapshot and clone

| Command | What it does |
|---|---|
| `pt sandbox snapshot <id>` | Point-in-time disk snapshot of a running sandbox. |
| `pt sandbox snapshots <id>` | List its snapshots. |
| `pt sandbox snapshot-rm <id> <snap>` | Delete one snapshot. |
| `pt sandbox restore <id> [--snapshot id] [--no-wait] [--timeout s]` | Roll a sandbox back to a snapshot (latest by default). Waits for `running`. |
| `pt sandbox fork <id>` | Fork a running sandbox into a new one. |
| `pt sandbox clone <id> [--snapshot id]` | New sandbox from the latest or a given snapshot. |
| `pt sandbox backup <id>` | Back up a running sandbox's filesystem off-host. |
| `pt sandbox restore-from-backup <id>` | Cold-boot the sandbox from its latest backup. |

## Build templates

See [Templates](templates.md).

| Command | What it does |
|---|---|
| `pt template build <name> --image <ref> [--entrypoint cmd]` | Build from an image. |
| `pt template list` / `get <id>` | List or show templates. |
| `pt template update <id> [--version v] [--cpu N] [--ram MB] [--disk GB] [--entrypoint cmd]` | Update the version or sandbox defaults. Rebuild to change the image. |
| `pt template rm <id>` | Delete. |

Build flags: `--cpu`, `--ram`, and `--disk` set the template's sandbox defaults. `--size-mb` caps the rootfs. `--region` pins the build. `--wait` blocks until ready (`--timeout`, default 1800 s).

## Manage volumes

`pt vol` (or `pt volume`) manages persistent, versioned disks. A `NAME:/path` operand is a path on a volume. Anything else is local. See [Volumes](volumes.md).

```bash
pt vol cp -r ./dataset data:/dataset          # upload a tree (creates `data` if missing)
pt sandbox create -t pt-base -v data:/data -v models:/models:ro
pt vol cp data:/out/report.pdf .              # download
pt vol log data                               # history, newest first
```

| Command | What it does |
|---|---|
| `pt vol create <name>` | Create a volume. |
| `pt vol list [--all] [--limit n]` | List volumes. `--all` includes temporary ones. |
| `pt vol info <name>` | Show one volume and its live mounts. |
| `pt vol mounts <name>` | List the volume's live mounts across every sandbox. |
| `pt vol rename <name> <new>` | Rename. Mounts keep working. |
| `pt vol delete <name> [--missing-ok]` | Delete a volume and its history. Refused while mounted. |
| `pt vol limits` | Your organization's volume limits and usage. |
| `pt vol ls <NAME:/dir> [-r] [--at ref]` | List a directory, at head or at a commit or tag. |
| `pt vol cat <NAME:/file> [--at ref]` | Print a file. |
| `pt vol cp <src> <dst> [-r] [--overwrite] [--at ref]` | Upload, download, or copy inside a volume. `-` is stdin or stdout. Uploads skip data the volume already holds. |
| `pt vol mv <NAME:/a> <NAME:/b> [--overwrite]` | Move or rename inside one volume. |
| `pt vol rm <NAME:/path> [-r]` | Remove a file, or a directory with `-r`. |
| `pt vol log <name> [--limit n] [--before cursor]` | Commit history, newest first (default 20). |
| `pt vol tag <name> [tag] [ref] [-d]` | Tag a commit (head by default). No tag lists tags. `-d` removes one. |
| `pt vol restore <name> <ref>` | Make a commit or tag current again, as a new commit. |
| `pt vol fork <name> <new> [--at ref]` | Create a new volume from a commit (head by default). |
| `pt vol commit\|pull\|status <sbx_id>:/mount` | Commit a mount now, pull the latest version into it, or show its state. |
| `pt sandbox create -v NAME:/mount[:ro][:subdir=/path][:optional]` | Mount volumes at create. Repeatable. With `:optional`, the create never fails for that mount. See [Optional mounts](volumes.md#optional-mounts). |
| `pt shell -v NAME[:/mount][:ro]` | Open a shell in a throwaway sandbox with volumes mounted (at `/mnt/NAME` by default). On exit it commits every read/write mount and deletes the sandbox, unless `--keep`. |

Inside a sandbox, `pt-vol commit|pull|status /data` does the same for a mount without naming the sandbox.

## Manage browsers

`pt browser` manages headless Chromium browsers. `create`, `resume`, and `cdp-url` print a CDP URL, which is a credential. See [Browsers](browsers.md).

| Command | What it does |
|---|---|
| `pt browser create [--name n] [--idle-timeout minutes] [--region r] [--browser-profile bpf_…]` | Create a browser and print its CDP URL. `--browser-profile` starts it with a saved profile's cookies and localStorage. |
| `pt browser list` / `get <id>` | List browsers or show one. |
| `pt browser pause <id>` / `resume <id>` | Pause, which closes every CDP connection. Resume prints a fresh CDP URL. |
| `pt browser cdp-url <id> [--ttl seconds] [--rotate]` | Mint a CDP URL. `--rotate` invalidates every earlier URL. |
| `pt browser rm <id>` | Delete the browser and its profile permanently. |
| `pt browser save-profile <id> <profile-id>` | Save the browser's cookies and localStorage into a saved profile. Prints counts and origins, never values. |
| `pt browser profile create <name>` / `list` / `get <id>` / `rm <id>` | Manage saved profiles. |
| `pt browser profile upload <id> <file.json>` | Replace a profile with a Playwright `storageState` file. |
| `pt browser profile download <id> [file]` | Write the profile's `storageState` JSON to a file (mode 0600) or stdout. It holds live session cookies. |

## Manage keys and webhooks

See [API keys](api-keys.md) and [Webhooks](webhooks.md).

| Command | What it does |
|---|---|
| `pt key create --name <n> [--scope a,b] [--expires-in days]` | Mint an API key. The secret prints **once**. Default scope `*`. |
| `pt key scopes` | Available scopes and presets. |
| `pt key list` / `rm <id>` | List or revoke. |
| `pt webhook create --url https://… [--events a,b]` | Add an endpoint. The signing secret prints **once**. Default events `*`. |
| `pt webhook update <id> [--enable\|--disable] [--url u] [--events a,b]` | Pause or resume, or change the URL or events. |
| `pt webhook test <id>` | Send a test event. |
| `pt webhook deliveries <id> [--status s]` | List delivery attempts. Filter by status, such as `failed` or `dead_letter`. |
| `pt webhook retry <id> <deliveryId>` | Retry one failed or dead-letter delivery. |
| `pt webhook list` / `rm <id>` | List or delete. |

## Manage secrets

`pt secret` stores an organization credential that a sandbox can spend but never holds. See [Secrets](secrets.md).

The value is never a flag. The CLI reads it from a hidden prompt, or from stdin when there is no terminal, so it stays out of shell history and CI logs.

```bash
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
pt sandbox create -t pt-base --secret search-api       # attach at create
pt sandbox secrets $SBX                                # what does this sandbox carry?
```

Store the full header value, scheme prefix included. The proxy writes it as is.

| Command | What it does |
|---|---|
| `pt secret create <name> --allow h1,h2 --header a,b [--description d] [--on-echo block\|redact]` | Store a secret. `--allow` takes exact hostnames, no wildcards. `--header` names the headers that get the value. |
| `pt secret list [--limit n] [--cursor c]` | List secrets. No command returns a value. |
| `pt secret get <name\|id>` | One secret and its live bindings. |
| `pt secret rotate <name\|id>` | Store a new value. Bindings stay, so no sandbox is recreated. |
| `pt secret update <name\|id> [--name n] [--description d] [--allow h1,h2] [--header a,b] [--on-echo block\|redact]` | Edit metadata or routing. Change the value with `rotate`. |
| `pt secret rm <name\|id>` | Revoke every binding and erase the value. |
| `pt secret bind <secret> --sandbox <id> --alias <name>` | Let one sandbox spend a secret. |
| `pt secret unbind <bindingId>` | Revoke one binding. |
| `pt sandbox create --secret <name>` | Attach a secret at create. Repeatable. |
| `pt sandbox secrets <id>` | What the sandbox carries, and whether each is `armed`, `arming`, or `unavailable`. |

A secret name matches `^[a-z][a-z0-9_-]{0,63}$`. Editing `--allow`, `--header`, or `--on-echo` needs the `secrets:use` scope as well as `secrets:write`. Each list you pass replaces the stored list.

## View billing and audit

See [Billing](billing.md) and [Audit log](audit.md). Limits and the audit log are owner/admin only.

| Command | What it does |
|---|---|
| `pt billing account` | Show the org account: credit balance, auto top-up, and billing status. |
| `pt billing usage` | Current billing-period usage. |
| `pt billing ledger [--limit n]` | Credit ledger entries: top-ups and charges. |
| `pt billing limits` | Show usage limits. |
| `pt billing limits [--limit USD] [--alert USD]` | Set the monthly limit or alert threshold. An empty string clears one. |
| `pt audit list [--action prefix] [--actor id] [--status s] [--limit n]` | List audit-log events. Filter by action prefix, actor, or status (`ok`, `denied`, `error`). |

## Wire up an AI agent

`pt mcp` runs a stdio MCP server and adds it to your coding agent's config. See [AI agents](agents.md) for the tools and permissions.

| Command | What it does |
|---|---|
| `pt mcp init <claude\|cursor\|windsurf>` | Add the server to the agent's MCP config. Backs up to `.bak` and writes no token. |
| `pt mcp config [--with-token]` | Print the config snippet. `--with-token` embeds a plaintext key for clients that cannot read the keychain. |
| `pt mcp start [--readonly] [--permissions <groups>] [--sandbox <id>]` | Run the server on stdio. Agents launch this. |

## Call any endpoint

`pt api` sends an authenticated request to any endpoint in the [REST API](/docs/api).

```bash
pt api /v1/sandboxes
pt api POST /v1/sandboxes -d '{"template":"pt-base","cpu":2}'
pt api /v1/sandboxes/<id>/metrics -o yaml
```

| Command | What it does |
|---|---|
| `pt api [METHOD] <path> [-d json\|@file\|-] [--query "k=v&k2=v2"]` | Authenticated request to any endpoint. GET by default, POST when `-d` is given. |
| `pt open` | Open the dashboard. |
| `pt completion bash\|zsh\|fish` | Print a shell completion script. |
| `pt update [--dry-run]` | Update the CLI to the latest version. `upgrade` works too. |

Run `pt <cmd> --help` for every flag of a command.

## Examples

Create a sandbox, start a server, and expose it. `setsid` keeps the server alive after `exec` returns.

```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox cp ./server.sh $SBX:/workspace/server.sh
pt sandbox exec $SBX 'setsid sh /workspace/server.sh >/tmp/server.log 2>&1 </dev/null &'
URL=$(pt sandbox expose $SBX 8080)
curl "$URL"
```

Build a template once, then create sandboxes from it.

```bash
pt template build py312 --image python:3.12-slim --wait
SBX=$(pt sandbox create -t py312 -q)
pt sandbox exec $SBX 'python3 -V'
```

Script it in CI with a scoped key and JSON output.

```bash
export PLATINUM_API_KEY=pt_live_…
pt sandbox list --state running -o json | jq -r '.[].id'
pt sandbox exec "$SBX" 'make test' || echo "tests failed with $?"
```
