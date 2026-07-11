# @platinum-dev/sdk

Typed TypeScript client for [Platinum](https://github.com/kortix-ai/platinum) —
hardware-isolated sandbox microVMs (one Cloud Hypervisor VM per sandbox, sub-second
boots via a warm pool).

> **Not on npm yet.** Until the first publish, install from source:
> `git clone` the repo and import `packages/sdk-ts/src/index.ts` directly
> (Bun and ts-aware bundlers consume it as-is), or `bun run build` and import `dist/`.

## Quickstart

```ts
import { Platinum } from '@platinum-dev/sdk';

const dn = new Platinum({
  token: process.env.PT_TOKEN!,          // API key (pt_live_…) — mint in the dashboard
  url:   process.env.PT_API_URL,         // e.g. https://api.platinum.dev
});

// Create → running in one round-trip (server holds the POST until ready).
const sbx = await dn.sandboxes.create(
  { template: 'pt-base', env: { GREETING: 'hi' } },
  { waitForRunning: true },
);

const r = await sbx.exec(['uname', '-a']);
console.log(r.exit_code, r.stdout);

await sbx.delete();
```

Expose a port in the same call (no second round-trip):

```ts
const sbx = await dn.sandboxes.create(
  { template: 'pt-base', expose: [{ port: 8000, public: true }] },
  { waitForRunning: true },
);
console.log(sbx.exposedUrl(8000));   // reachable preview URL
```

Build a custom image inline (cache-hit on repeat, built on first use):

```ts
import { Template, Platinum } from '@platinum-dev/sdk';

const image = Template.fromPythonImage('3.12-slim').pipInstall(['fastapi', 'uvicorn']).workdir('/app');
const sbx = await dn.sandboxes.create({ image }, { waitForRunning: true, waitTimeoutMs: 600_000 });
```

## Configuration

| Option / env | Default | Meaning |
|---|---|---|
| `token` / `PT_TOKEN` | — (required) | API key `pt_live_…`, org-scoped bearer token |
| `url` / `PT_API_URL` | `http://127.0.0.1:3000` | Control-plane URL |
| `timeoutMs` | `60000` | Per-request timeout (file transfer calls override per call) |

Server-side runtimes only (Node ≥ 20, Bun) — never ship an API key to a browser.

## What's wrapped today

| Area | Methods |
|---|---|
| Sandboxes | `create` (inline image, inline expose, server-side wait) · `get` · `list` · `delete` · `rename` |
| Lifecycle | `pause` · `resume` · `fork` · `snapshot` · `archive` · `backup` · `waitRunning` · `refresh` |
| Execution | `exec(argv)` · `sh(script)` · `runCode(code, {lang})` — python/bash/node/sh |
| Networking | `expose(port)` · `unexpose(port)` · `exposedUrl(port)` |
| Files (vsock) | `files.read/write/delete/list/stat/mkdir` — small files anywhere in the guest FS |
| Share (virtio-fs) | `share.get/put/list/stat/mkdir/delete/info` — bulk transfer, works while paused |
| Platform | `templates.list` · `Template` builder · `regions.list` · `me()` · `health.check` |

Not wrapped yet (REST endpoints exist; wrappers are on the roadmap): `stop`/`start`,
`clone`, `restore`, snapshot listing/deletion, `resize`, `migrate`, ssh-keys,
egress policy, `files find/grep/replace/watch`, metrics, usage, interactive
terminal (WebSocket), volumes, API-key management, webhooks, audit logs.

## Limits worth knowing (honest edition)

- **`files.write` bodies must stay ≤ 16 MiB** — larger writes currently truncate and
  fail through the vsock path. Use `share.put` for anything big (verified fine to
  hundreds of MiB) and for bulk trees.
- **`exec`/`runCode` are buffered**, not streaming: output arrives after the command
  exits. Default timeout 30 s — pass `timeoutMs` for longer runs. `runCode` source is
  capped at 1 MiB.
- **The default `pt-base` template is busybox-based** — no git, pip, node, or even the
  `httpd` applet inside (`nc` and `wget` are available). Use an inline `image`/template
  built from a real distro image when you need tooling.
- **Background processes are reaped when their `exec` call returns.** To leave a server
  running (e.g. before hitting an exposed port), daemonize it:
  `setsid sh -c '<server loop>' >/dev/null 2>&1 < /dev/null &` — see
  [`examples/03-expose-service.ts`](./examples/03-expose-service.ts).
- Errors throw `PlatinumError` with `.status` (HTTP status; `0` for non-HTTP failures —
  a finer-grained error taxonomy is planned pre-1.0).

## Examples

Runnable scripts in [`examples/`](./examples): create→exec→delete, files vs share
(including the 16 MiB boundary), expose + fetch a live service.

```sh
PT_API_URL=… PT_TOKEN=… bun examples/01-create-exec-delete.ts
```

## License

MIT
