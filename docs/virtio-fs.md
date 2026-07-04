---
title: virtio-fs Share
description: A host-guest shared directory for bulk file transfer — no RPC overhead.
---

Every sandbox has a virtio-fs share between the host and the guest.

```
host: <DATA_ROOT>/vms/<sbx>/share/   ◀──── /v1/sandboxes/:id/share/*
       │
       │ virtiofsd  (one per sandbox, vhost-user FUSE, --cache=auto)
       ▼
guest: /mnt/pt-share            ◀──── any process in the VM reads/writes
        (mounted by pt-init OR backstopped by invm-agent)
```

The bytes on each side are the same directory on the host's disk. A write
from inside the VM is immediately visible to the share routes, and vice
versa. Transfers go through a vhost-user FUSE channel with `--cache=auto`;
there is no DAX / shared-memory window.

What the share gives you:

- POSIX semantics (atomic rename, fsync, xattrs, POSIX ACLs)
- The dir survives `pause`/`resume` and is on disk even when the sandbox is
  stopped — staging artefacts before `/start` is a valid flow
- No per-file size ceiling for data written **from inside the guest**; HTTP
  uploads through `share/put` are capped (see [Upload size cap](#upload-size-cap))

## API

All request paths are relative to the share root. Empty string = root.
Responses echo paths root-anchored with a leading slash: `put?path=a/b.txt`
returns `{"path": "/a/b.txt"}`.

| Method | Route | Body |
|---|---|---|
| `GET`    | `/v1/sandboxes/:id/share/info`               | — → `{guest_mount, sandbox_id, fs_type, max_put_bytes}` |
| `GET`    | `/v1/sandboxes/:id/share/list?path=…`        | — → `{entries:[{name,size,is_dir,mode,mtime_ms},…], path}` |
| `GET`    | `/v1/sandboxes/:id/share/stat?path=…`        | — → `{size,is_dir,mode,mtime_ms}` |
| `GET`    | `/v1/sandboxes/:id/share/get?path=…`         | — → raw bytes (`application/octet-stream`) |
| `POST`   | `/v1/sandboxes/:id/share/put?path=…`         | raw bytes → `{path, bytes}` |
| `POST`   | `/v1/sandboxes/:id/share/mkdir?path=…`       | — → `{}` |
| `DELETE` | `/v1/sandboxes/:id/share/delete?path=…&recursive=1?` | — → `{}` |

Paths are sanitised on the host side: `..` and absolute paths can't escape
the share root.

Write semantics worth knowing:

- `put` **auto-creates parent directories** — `put?path=a/b/c.txt` needs no
  prior `mkdir`.
- `put` opens the target with `O_TRUNC`: every put replaces the whole file.
  There is no append or chunk operation.
- Non-recursive `delete` of a non-empty directory fails; pass `recursive=1`.

### Error bodies are plain text

Share errors are forwarded straight from the host-agent as plain text, not
JSON:

| Case | Response |
|---|---|
| `get`/`stat` on a missing path | `404` `no such file or directory` |
| `get` on a directory | `400` `is a directory` |
| non-recursive `delete` of a non-empty dir | `409` `directory not empty` |

Don't assume a JSON error envelope on `share/*` routes. The one exception is
the upload-size rejection below, which the control plane returns as JSON.

## Upload size cap

`POST /share/put` rejects bodies larger than `max_put_bytes` — default
**128 MiB** — up front on the `Content-Length` header, before a byte is
read:

```json
HTTP 413
{ "error": "file too large for the share upload",
  "code": "payload_too_large",
  "max_bytes": 134217728 }
```

Read the effective limit from `GET /share/info` (`max_put_bytes`) before a
bulk upload. Because `put` is whole-file `O_TRUNC` with no append op, files
above the cap **cannot be uploaded through the HTTP API at all**. Options:

- Produce or download the data from inside the guest (e.g. `exec` a
  `curl`/`wget` that writes to `/mnt/pt-share/…`). Guest-side writes to the
  share are not size-capped.
- Operators can raise the cap by setting **both** `PT_SHARE_MAX_PUT_BYTES`
  and `PT_MAX_REQUEST_BODY_BYTES` (the former is clamped to the latter).

No quota on the share: the put cap limits single HTTP uploads only. A
process inside the guest can write unbounded data to `/mnt/pt-share`, which
lands on the host's shared disk. There is no size ceiling or cleanup other
than sandbox delete — budget accordingly for long training runs.

## Differences vs `/files/*`

| | `/files/*` (vsock) | `/share/*` (virtio-fs) |
|---|---|---|
| Backing | the whole guest FS | per-sandbox shared dir |
| Size limit | hard ~16 MiB per write — larger PUTs truncate and 502, see [exec & files](exec-files.md) | 128 MiB per HTTP put (default); unbounded from inside the guest |
| Works while paused | no (needs running guest) | yes (host-side dir) |
| Path scope | any path inside guest (`/etc/hosts`, `/root/…`) | only `/mnt/pt-share/*` |
| Use for | small config writes, exec output | bulk transfer, model weights, training data, agent outputs |

`/files/*` is still the right call when you need to write to a specific
absolute path inside the guest (e.g. `/etc/nginx/conf.d/app.conf`). Use
`/share/*` for everything bulk. [exec & files](exec-files.md) is the
reference for `/files/*` behavior.

## SDK

```ts
const sbx = await dn.sandboxes.create({ template: "kortix-computer", type: "ephemeral" });
await sbx.waitRunning();

// Drop an input file in. put() is capped per request — GET /share/info
// reports the limit as max_put_bytes (see "Upload size cap" above).
await sbx.share.put("inputs/inputs.parquet", fs.readFileSync("./inputs.parquet"));

// Run training in the guest; outputs land in /mnt/pt-share/ on the host
// without going through vsock.
await sbx.exec(["python", "-m", "train", "--out", "/mnt/pt-share/runs/r1/"]);

// Pull them back.
for (const e of (await sbx.share.list("runs/r1")).entries) {
  if (e.is_dir) continue;
  fs.writeFileSync(e.name, await sbx.share.get("runs/r1/" + e.name));
}
```

## Lifecycle and failure modes

- **The share routes never need a running guest.** They operate directly on
  the host-side directory (created lazily if missing), so `put`/`get`/`list`
  return `200` on a paused or stopped sandbox. Stage inputs before `/start`;
  collect outputs after `pause`.
- **Pause/resume:** the directory on disk survives untouched. The `virtiofsd`
  daemon does not — it is killed on pause and a fresh one is started on
  resume at a new per-restart socket path.
- **If the guest mount is missing** (virtiofsd failed to start, or a custom
  rootfs lacks the kernel modules), the failure is silent on the host side:
  `share/*` routes keep returning `200`, but inside the guest
  `/mnt/pt-share` is an unmounted empty directory — guest writes there stay
  in the guest and never reach the host. If a guest-written file doesn't
  show up in `share/list`, check the mount from inside the guest:
  `exec` `mount | grep pt-share`.
- **Custom rootfs:** your image must ship `fuse.ko` + `virtiofs.ko` under
  `/lib/modules/<kver>/`. Both `pt-init` and `invm-agent` attempt the
  mount, so custom-PID-1 images that skip our init still get it. The
  default templates already include the modules.
