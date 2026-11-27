---
title: Daytona SDK compatibility
icon: Plug
description: Run the Daytona SDK against Platinum with no code changes.
---

Run your Daytona SDK code on Platinum unchanged. Point the SDK at a Platinum [API key](../api-keys.md) and Platinum's Daytona endpoint. The native `/v1/*` API stays available with the same key.

## Setup

Install the 0.x Daytona SDK. The 2.x SDK ignores `DAYTONA_API_URL` and sends your key to Daytona.

```bash
npm install @daytona/sdk@0
```

Set two environment variables:

```sh
export DAYTONA_API_KEY=pt_live_...
export DAYTONA_API_URL=https://api.platinum.dev/api/daytona
```

Then use the Daytona SDK as before. Daytona's `snapshot` parameter selects a Platinum [template](../templates.md).

```ts
import { Daytona } from '@daytona/sdk';

const client = new Daytona();
const sandbox = await client.create({ snapshot: 'pt-base' });
const result = await sandbox.process.executeCommand('echo hello');
await sandbox.fs.uploadFile(Buffer.from('value'), '/tmp/value.txt');
console.log(result.result, String(await sandbox.fs.downloadFile('/tmp/value.txt')));
await client.delete(sandbox);
```

## Compatibility matrix

An unsupported operation returns a typed error (`statusCode`, `message`, `code`) with HTTP `501`. It never returns a false success. The snapshot registry, volume API, and object storage are not routed and return `404`.

### Sandbox lifecycle

| Capability | Status | Notes |
|---|---|---|
| Create, get, list, delete | Supported | List returns `{ items, nextCursor, total }` |
| Start / stop / pause / archive | Supported | |
| Fork | Supported | Disk only. The fork cold-boots, so files survive and processes do not ([details](../snapshots.md#compare-what-survives-what)) |
| Resize (CPU / memory / disk) | Supported | |
| Auto-stop timer | Supported | Minute granularity |
| Auto-archive / auto-delete timers | Supported | Rounded up to whole days |
| List filters and sort | Supported | id, name, labels, state, snapshot, region, CPU/memory/disk ranges, created-at range |
| Environment variables and labels | Supported | Labels are set at create and returned verbatim |
| Template selection (Daytona `snapshot`) | Supported | e.g. `pt-base` |
| Preview URL | Supported | Returns `url` and `token` |
| Network settings (read and update) | Supported | Maps to Platinum's [egress policy](../networking.md), including `networkBlockAll` at create |
| Sandbox metrics | Supported | CPU, memory, and disk for one sandbox |
| Set labels after create (`PUT /labels`) | Unsupported | `PATCH /:id` renames only |
| Inline image build (`buildInfo`) | Unsupported | Rejected at create. Name a template through `snapshot` |
| Volumes | Unsupported | Use Platinum [volumes](../volumes.md) through the native API |
| Snapshot registry | Unsupported | `snapshot` on create names a template |

### Run code and commands

| Capability | Status | Notes |
|---|---|---|
| Foreground command execution | Supported | `result` is stdout and stderr combined, returned at completion |
| Code execution | Supported | `argv` and `envs` are honoured |
| Chart artifacts | Always empty | The call succeeds, and `artifacts.charts` is `[]` |
| Sessions | Partial | One shell per session, so `cd` and `export` persist. `getSessionCommandLogs` returns empty strings: read `output` from the exec result. `sendSessionCommandInput` returns `501` |
| PTY | Unsupported | Use Platinum [managed processes](../processes.md) for interactive work |

### Files

| Capability | Status | Notes |
|---|---|---|
| List, read, write, stat, mkdir, delete | Supported | `info` returns `owner` and `group` as empty strings |
| Upload | Supported | Both the original and the `upload-v2` multipart shapes |
| Bulk upload / bulk download | Supported | A bulk download takes up to 64 paths and 128 MiB |
| Move / rename | Supported | |
| Permissions | Supported | |
| Find | Supported | Searches file **contents** and returns matches with line numbers |
| Search | Supported | Searches file **names** by glob and returns `{ files: [] }` |
| Replace | Supported | The pattern is a **regular expression**, as in Daytona. A missing path is a per-file failure |
| Git, LSP, GUI automation | Unsupported | |

> **Warning:** `find` greps contents and `search` globs filenames. Calling the wrong one returns an empty result, not an error.

### Sandbox info

| Capability | Status | Notes |
|---|---|---|
| User home directory, working directory | Supported | |
| Toolbox version | Supported | |
| System metrics | Supported | Guest CPU, memory, and disk |
| List ports, port-in-use check | Supported | Reports listeners inside the guest |

### Secrets

Daytona secrets become environment variables in the sandbox. Platinum secrets never enter the sandbox, so the layer does not support Daytona secrets. Create and attach secrets with Platinum's native [secrets API](../secrets.md).
