---
icon: Braces
title: TypeScript SDK
description: The TypeScript client for the Platinum API. Create sandboxes, run commands, and manage files, volumes, browsers, and templates.
---

`@platinum-dev/sdk` is the TypeScript client for the Platinum API. This page is the full reference. For a first walkthrough, read the [quickstart](../quickstart.md).

## Install

```bash
npm install @platinum-dev/sdk
```

Requires Node 18 or later, or Bun. Use it server-side.

## Create a client

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({
  url: "https://api.platinum.dev",
  token: process.env.PT_TOKEN,
});
```

`timeoutMs` sets the per-request deadline. The default is 60 seconds.

## Create a sandbox and run a command

With `waitForRunning: true`, the server holds the create call until the sandbox is `running`. The client does not poll.

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", env: { GREETING: "hi" } },
  { waitForRunning: true },
);

const r = await sbx.exec(["uname", "-a"]);
console.log(r.exit_code, r.stdout);
r.check();

await sbx.runCode("print(2+2)", { lang: "python" });
await sbx.delete();
```

### Create options

Pass `template` or `image` ([declarative builder](../declarative-builder.md)), not both. A first inline build can take longer than the default 60-second wait, so raise `waitTimeoutMs` for it.

```ts
const sbx = await client.sandboxes.create(
  {
    template: "pt-base",              // or image: <Template> for an inline build
    auto_stop_minutes: 15,           // lifecycle timers; 0 disables one
    auto_delete_days: 30,
    region: "eu-west",
    cpu: 2,
    ram_mb: 2048,
    disk_gb: 10,
    env: { OPENAI_API_KEY: "…" },
    expose: [{ port: 8080, public: true }],
  },
  { waitForRunning: true },
);
```

The spec also accepts `ssh_keys`, `metadata`, and `volumes`. See [regions](../regions.md), [networking](../networking.md), and [volumes](#volumes).

| `client.sandboxes` | |
|---|---|
| `create(spec, opts?)` | Create a sandbox. Returns a `Sandbox` handle |
| `get(id)` | Full sandbox state |
| `connect(id)` | Handle for an existing sandbox |
| `list({ limit?, offset?, state? })` | `{ rows, total, has_more }` |
| `iterate({ state?, pageSize? })` | Async generator over every page |
| `rename(id, name)` | Set or clear the label. `null` clears |
| `delete(id)` | Destroy the sandbox |

## Run commands

```ts
const r = await sbx.exec(["uname", "-a"]);   // argv (execve) or a string (sh -c)
r.check();                                    // throws on non-zero exit
console.log(r.exit_code, r.stdout, r.stderr);

await sbx.sh("echo hi && ls /");
await sbx.runCode("print(2+2)", { lang: "python" });   // python | bash | node | sh
```

`exec` and `runCode` time out after 30 seconds by default. Raise it with `{ timeoutMs }`. Without `lang`, `runCode` uses the sandbox's create-time `language`. Output is buffered. See [exec](../exec.md).

## Run something that outlives the call

Use `sbx.process` for a server, build, watcher, or REPL that keeps running after the call returns.

```ts
const p = await sbx.process.start({ cmd: ["python3", "-u", "-m", "http.server", "8080"], cwd: "/tmp" });

for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "stdout" && /serving/i.test(ev.text)) break;   // the server is up
}

await p.signal("SIGTERM");
```

`start()` returns a `ProcessHandle`. Use it to stream or read output, send input, wait, stop the program, or resize a PTY. `sbx.process.get(handle)` reconnects later. `sbx.process.list()` lists the sandbox's processes. See [managed processes](../processes.md).

## Work with files

One `write` body is at most 100 MiB. A larger body gets a `413` and nothing is written. For bulk data, download it inside the sandbox with `exec`, or use a [volume](#volumes).

```ts
await sbx.files.write("/app/config.json", JSON.stringify({ debug: true }));
const buf = await sbx.files.read("/app/config.json");   // Uint8Array
console.log(new TextDecoder().decode(buf));

for await (const ev of sbx.files.watch("/app", { maxSeconds: 60 })) {
  if (ev.event === "change") console.log(ev.data.type, ev.data.path);
}
```

| `sbx.files` | |
|---|---|
| `read(path)` / `write(path, body)` | Read to `Uint8Array`. Write a string, bytes, or `Blob` |
| `delete(path, { recurse? })` | Remove a file or tree |
| `exists(path)` | Boolean. Does not throw on a missing path |
| `list(path)` / `stat(path)` / `mkdir(path)` | Entries, metadata, or create a directory |
| `find(path, pattern, { max? })` | Filename glob search |
| `grep(path, pattern, { max? })` | Recursive content search. Returns `file:line:content` strings |
| `replace(path, find, replace, { glob? })` | In-place regex find and replace |
| `watch(path, { intervalMs?, maxSeconds? })` | Async iterator of `ready`, `change`, and `heartbeat` events. Ends after `maxSeconds` (default 300) |

See [filesystem](../filesystem.md).

## Expose a port

Expose a port at create with `expose`, or on a running sandbox:

```ts
const { url, token } = await sbx.expose(3000, { ttlSeconds: 3600 });  // private preview URL
await sbx.expose(8080, { public: true });                            // public, no token
console.log(sbx.exposedUrl(8080));
await sbx.unexpose(3000);
```

| `sbx` networking | |
|---|---|
| `expose(port, { public?, ttlSeconds? })` | Preview URL, private with a token by default. `public: true` drops the token |
| `unexpose(port)` | Remove an exposure |
| `exposedUrl(port)` | URL of an exposed port, or `null` |
| `revokeExposeToken(token, reason?)` | Revoke one token. The port stays up |
| `setEgressPolicy({ mode, cidrs })` | Outbound policy. `allow` blocks the listed CIDRs. `deny` allows only them |
| `addSshKeys(keys)` | Replace `/root/.ssh/authorized_keys` |

See [networking](../networking.md).

## Lifecycle and persistence

```ts
await sbx.stop({ waitForStopped: true });   // keeps disk and identity
await sbx.start({ waitForRunning: true });

const twin = await sbx.fork();              // snapshot + boot a running copy
await sbx.snapshot();
await sbx.restore();                        // roll back to the latest snapshot
```

| Lifecycle | |
|---|---|
| `refresh()` | Re-fetch sandbox state |
| `waitRunning(opts?)` / `waitState(target, opts?)` | Poll until `running` or a target state. A failed state throws |
| `stop(opts?)` / `start(opts?)` | Stop keeps disk and identity. Start boots it again |
| `pause()` / `resume()` | Pause and resume |
| `resize({ cpu?, ram_mb?, disk_gb? })` | Resize a stopped sandbox, or grow a running sandbox's `disk_gb` in place. Disk only grows |
| `rename(name)` / `archive()` | Relabel, or archive to free resources |
| `delete()` / `kill()` | Destroy. `kill` is an alias |
| `metrics()` / `usage({ sinceMs? })` | Live CPU, memory, and disk, and billed usage |
| `events({ limit?, before? })` | `{ events, next_cursor }`, newest first. Each event has `id`, `time`, `type`, `severity`, `message`, `detail`. Pass `next_cursor` as `before` for older events |

| Snapshots | |
|---|---|
| `snapshot({ scrub_env?, clear_tmp?, clear_ssh_keys? })` | Point-in-time disk snapshot. The flags wipe secrets first |
| `listSnapshots()` / `deleteSnapshot(id)` | Manage this sandbox's snapshots |
| `restore({ snapshotId? })` | Roll this sandbox back. Latest when omitted |
| `clone({ snapshotId? })` | Boot a new sandbox from a snapshot. The source keeps running |
| `fork()` | Snapshot and boot a running copy in one call |
| `backup()` / `restoreFromBackup()` | Off-host backup and restore |

See [snapshots](../snapshots.md).

## Volumes

`client.volumes` manages persistent, versioned disks. Mount them at create with `volumes`, or on a running sandbox with `sbx.volumes`. `vol.files` works without a sandbox. See [volumes](../volumes.md).

```ts
const vol = await client.volumes.open("data");                  // get or create
await vol.files.write("/config.json", JSON.stringify({ debug: true }));

const sbx = await client.sandboxes.create(
  { template: "pt-base", volumes: { "/data": vol, "/models": (await client.volumes.get("models")).readOnly() } },
  { waitForRunning: true },
);
await sbx.exec("echo done > /data/result.txt");
const r = await sbx.volumes.get("/data").commit();              // durable on return
console.log(r.commit_id, r.overwritten);
```

| `client.volumes` | |
|---|---|
| `open(name)` / `create(name)` | Get or create. `create` throws `VolumeExistsError` when the name is taken |
| `create(name, { source })` / `testSource(source)` | Start from a bucket ([Connect your own bucket](../volumes.md#connect-your-own-bucket)). Test a bucket's keys first |
| `get(nameOrId)` | A `Volume` handle |
| `list({ limit?, before?, includeTemporary? })` | Await one page `{ volumes, nextCursor }`, or `for await` every volume |
| `rename(oldName, newName)` / `delete(nameOrId, { missingOk? })` | Rename, or delete. Delete is refused while mounted |
| `temp()` | A temporary volume, deleted by `close()` or `await using` |
| `limits()` | Your organization's volume limits and usage |

| `Volume` | |
|---|---|
| `files.list(path?, { recursive?, at?, limit? })` / `files.stat(path, { at? })` | Entries or metadata, at head or a commit or tag |
| `files.read(path, opts?)` / `files.readBytes(path, opts?)` / `files.readText(path, opts?)` | A stream, bytes, or text. `opts` takes `at` and `range: { offset, length? }` |
| `files.write(path, data, { overwrite?, mode? })` | Write one file as one commit. `overwrite` defaults to `true` |
| `files.upload((up) => { up.dir(src, dst); up.file(src, dst); up.mkdir(dst) }, { overwrite? })` | Upload many files. Data the volume already holds is not sent |
| `files.copy(src, dst, { recursive?, overwrite? })` / `files.move(src, dst, { overwrite? })` / `files.remove(path, { recursive? })` | Change files, one commit each |
| `history({ limit?, before? })` / `getCommit(ref)` | Commits, newest first. One commit by id, tag, or `head` |
| `tag(name, commit?)` / `untag(name)` / `tags()` | Pin a commit by name |
| `restore(ref)` / `fork(name, { at? })` | Make a version current again, or start a new volume from one |
| `subdir(path)` / `readOnly()` / `optional()` | Mount specs for `volumes` and `attach`. See [Optional mounts](../volumes.md#optional-mounts) |
| `mounts()` / `refresh()` / `rename(name)` / `delete()` | Live mounts, re-read, rename, delete |
| `health({ probe? })` | Why the volume is stuck: `status`, `reason`, `reasons` |
| `source()` / `connectSource(source)` / `testSource()` / `syncSource(direction?)` / `sourceRuns()` / `disconnectSource()` | The connected bucket: show, connect, test, sync (`import` or `export`), runs, disconnect |

| `sbx.volumes` | |
|---|---|
| `attach(path, volume)` / `detach(path, { commit? })` / `list()` | Mount on a running sandbox, unmount (commits first), list mounts |
| `get(path).commit()` | Commit now, durable on return. `ReadOnlyMountError` on a read-only mount |
| `get(path).pull()` | Commit, then switch to the latest version. `VolumeBusyError` with `holders` while files are open |
| `get(path).info()` | Mount state and uncommitted bytes |

## Browsers

`client.browsers` manages headless Chromium browsers with persistent profiles. `create` and `resume` wait until CDP is ready, up to 260 seconds. Return values keep the API's snake_case fields. See [browsers](../browsers.md).

```ts
import { chromium } from "playwright";

const browser = await client.browsers.create({ name: "checkout-bot", idempotencyKey: "checkout-bot-1" });
const pw = await chromium.connectOverCDP(browser.cdp_url);
```

| `client.browsers` | |
|---|---|
| `create({ name?, idle_timeout_minutes?, region?, profile_id?, idempotencyKey? })` | Create a browser, signed in from a saved profile when `profile_id` is given. Returns it with `cdp_url` and `cdp_url_expires_at` |
| `list({ limit?, offset? })` / `get(id)` | One page `{ rows, total, has_more }`, or one browser. Neither returns a CDP URL |
| `pause(id)` / `resume(id)` | Pause, which closes every CDP connection. Resume returns a fresh `cdp_url` |
| `cdpUrl(id, { ttlSeconds?, rotate? })` | Mint `{ cdp_url, expires_at }`. `rotate` invalidates every earlier URL |
| `delete(id)` | Delete the browser and its profile permanently |
| `saveProfile(id, profileId)` | Overwrite a saved profile with this browser's cookies and localStorage |
| `profiles.create(name)` / `profiles.list({ limit?, offset? })` / `profiles.get(id)` / `profiles.delete(id)` | Manage [saved profiles](../browsers.md#saved-profiles). Reads return counts and origins, never values |
| `profiles.upload(id, state)` / `profiles.download(id)` | Replace or read the state as Playwright `storageState` JSON |

## Templates

Build a template once and reuse it by name, or pass the builder inline to `create`:

```ts
import { Template } from "@platinum-dev/sdk";

const image = Template.fromPythonImage("3.12-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .workdir("/app");

await image.build(client, { name: "my-api" });

// Or boot inline (identical specs cache-hit to one template):
const sbx = await client.sandboxes.create(
  { image, env: { PORT: "8080" } },
  { waitForRunning: true, waitTimeoutMs: 600_000 },
);
```

Start from `fromImage()`, or a shortcut for Python, Node, Bun, Ubuntu, Debian, or Alpine. Chain steps for packages (pip, npm, apt), files, env vars, workdir, user, and entrypoint. See the [declarative builder](../declarative-builder.md).

## Spend a secret without holding it

`client.secrets` stores an organization credential. The egress proxy writes it into requests to the hosts you allow, and the sandbox never holds the value. See [Secrets](../secrets.md) for examples and how to choose the allowed hosts.

| `client.secrets` | |
|---|---|
| `create({ name, value, allow, headers?, description?, on_echo?, mode? })` | Store a credential. Returns metadata. `mode` is `"header"` (default, needs `headers`) or `"placeholder"` |
| `list({ limit?, cursor? })` | `{ items, total, cursor }` |
| `get(id)` | Metadata and the secret's live bindings |
| `update(id, { description?, allow?, headers?, on_echo? })` | Edit metadata or routing |
| `rotate(id, value)` | New value, same bindings. Bound sandboxes are not recreated |
| `delete(id)` | Revoke every binding and erase the value |
| `bind({ sandbox_id, secret, alias })` | Let one sandbox spend it |
| `unbind(bindingId)` | Revoke one binding |

| On a sandbox | |
|---|---|
| `sandboxes.create({ …, secrets: [...] })` | Attach up to 16 at create. Entries are `"name"` or `{ secret, alias?, header? }`. `alias` names a placeholder-mode secret's variable |
| `sbx.secrets.list()` | What the sandbox carries, and whether each is `armed`, `arming`, or `unavailable` |
| `sbx.secrets.set([...])` | Replace the attached set. Sending the same set again does nothing |
| `sbx.secrets.detach(alias)` | Drop one by its alias |

## Other client methods

| Method | |
|---|---|
| `client.webhooks` | `create` / `list` / `update` / `delete` / `test` / `deliveries` / `retryDelivery`. See [webhooks](../webhooks.md) |
| `client.regions.list()` | Regions your organization can use |
| `client.me()` | Identity and role of the current key |
| `client.health.check()` | `{ status, ts }` |
| `client.request(method, path, body?, opts?)` | Call any endpoint, with typed errors and timeouts |

## Handle errors

Everything the SDK throws extends `PlatinumError`. It carries `.status`, `.code` (the API's error code), and `.body`. Branch on the subclass:

```ts
import { NotFoundError, ConflictError, RateLimitError } from "@platinum-dev/sdk";

try {
  await sbx.exec("true");
} catch (e) {
  if (e instanceof NotFoundError)  { /* sandbox gone */ }
  if (e instanceof ConflictError)  { /* inspect e.code, e.g. sandbox_not_running */ }
  if (e instanceof RateLimitError) { /* back off e.retryAfterSeconds */ }
}
```

The SDK retries a `429` or `503`, and a `502` or `504` on a GET or DELETE, up to 3 times. It backs off and honors `Retry-After`. `new Platinum({ retries: 0 })` turns retries off. A `RateLimitError` means the retries ran out.

| Error | Raised when |
|---|---|
| `ValidationError` | The request was rejected as invalid |
| `AuthenticationError` | The key is missing, invalid, or revoked |
| `ForbiddenError` | The key lacks the scope for that call |
| `NotFoundError` | The sandbox or template does not exist |
| `ConflictError` | The resource is in the wrong state for the call |
| `RateLimitError` | Too many requests. Back off with `.retryAfterSeconds` |
| `ServerError` | The API failed |
| `PlatinumTimeoutError` | A client deadline or a wait helper expired |
| `PlatinumConnectionError` | The connection failed. The original error is on `.cause` |

Volume calls raise subclasses keyed on `.code`: `VolumeNotFoundError` (a `NotFoundError`), `VolumeExistsError`, `VolumeBusyError` (with `.holders` and `.mounts`), `ReadOnlyMountError` (all `ConflictError`), `QuotaExceededError` (a `ForbiddenError`, with `.limit` and `.max`), and `CommitFailedError` (a `ServerError`, always safe to retry). See [volume errors](../volumes.md#errors).

## Use with agent frameworks

| Framework | Install | Guide |
|---|---|---|
| Mastra | `npm install @platinum-dev/mastra @mastra/core` | [Mastra](mastra.md) |

## Use the generated types

The SDK exports the request and response shapes from the OpenAPI spec. Use them with `client.request()`:

```ts
import type { Schemas, ApiPaths, ApiOperations } from "@platinum-dev/sdk";

type State = Schemas["schemas"]["SandboxState"];
```

The [terminal](../terminal.md) WebSocket, [API keys](../api-keys.md), [audit log](../audit.md), and [billing](../billing.md) have no typed method. Use `client.request()` and the [API reference](/docs/api) for those. The [Python SDK](python.md) has the same methods, plus browser saved profiles.
