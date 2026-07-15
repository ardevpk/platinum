---
icon: FolderSync
title: virtio-fs Share
description: A host-guest shared directory for bulk file transfer — no RPC overhead.
---

> **Disabled (2026-07-15).** The virtio-fs share is currently turned off: the platform no
> longer attaches `/mnt/pt-share` to sandboxes, the `share/*` API routes are not registered,
> and `sbx.share` is removed from the SDKs. Nothing in production used it and hot-plugging it
> per sandbox caused repeated boot/resume incidents. This page documents the feature for when
> it is re-enabled; the implementation is kept intact behind the `shareEnabled`/commented-route
> switches. Use the [files API](exec-files.md) for file I/O in the meantime.

Every sandbox has a shared directory: `/mnt/pt-share` inside the guest, the `share/*` routes
outside. Both sides see the same bytes instantly.

```mermaid
flowchart LR
    client["SDK / curl"] -->|"share/* routes"| cp["control plane"]
    subgraph host["host"]
        ha["host agent"]
        dir["&lt;DATA_ROOT&gt;/vms/&lt;sbx&gt;/share/"]
        vfsd["virtiofsd — one per sandbox<br/>vhost-user FUSE, --cache=auto"]
        ha -->|"direct file ops<br/>works while stopped"| dir
        dir <--> vfsd
    end
    cp --> ha
    subgraph guest["guest microVM"]
        mnt["/mnt/pt-share"]
    end
    vfsd <-->|"virtio-fs device, hot-plugged after boot:<br/>ch-remote add-fs + mount via in-VM agent"| mnt
```

## Read and write from outside

Seven routes, each with an SDK method. Paths are relative to the share root; empty path = root.
Responses echo paths root-anchored: `put?path=a/b.txt` returns `{"path": "/a/b.txt"}`.

| Method | Route | Returns |
|---|---|---|
| `GET`    | `…/share/info`                          | `{guest_mount, sandbox_id, fs_type, max_put_bytes}` |
| `GET`    | `…/share/list?path=…`                   | `{entries: [{name, size, is_dir, mode, mtime_ms}, …], path}` |
| `GET`    | `…/share/stat?path=…`                   | `{size, is_dir, mode, mtime_ms}` |
| `GET`    | `…/share/get?path=…`                    | raw bytes (`application/octet-stream`) |
| `POST`   | `…/share/put?path=…`                    | `{path, bytes}` |
| `POST`   | `…/share/mkdir?path=…`                  | `{}` |
| `DELETE` | `…/share/delete?path=…&recursive=1?`    | `{}` |

```ts
const sbx = await dn.sandboxes.create({ template: "my-template" });
await sbx.share.put("inputs/data.parquet", fs.readFileSync("./data.parquet"));
const { entries } = await sbx.share.list("inputs");
const buf = await sbx.share.get("inputs/data.parquet");   // Uint8Array
await sbx.share.delete("inputs", { recursive: true });
```

```python
sbx = dn.sandboxes.create(template="my-template")
sbx.share.put("inputs/data.parquet", open("data.parquet", "rb").read())
entries = sbx.share.list("inputs")["entries"]
buf = sbx.share.get("inputs/data.parquet")   # bytes
sbx.share.delete("inputs", recursive=True)
```

```bash
H="Authorization: Bearer $KEY"
curl -H "$H" --data-binary @data.parquet "$API/v1/sandboxes/$SBX/share/put?path=inputs/data.parquet"
curl -H "$H" "$API/v1/sandboxes/$SBX/share/list?path=inputs"
curl -H "$H" -o data.parquet "$API/v1/sandboxes/$SBX/share/get?path=inputs/data.parquet"
curl -H "$H" -X DELETE "$API/v1/sandboxes/$SBX/share/delete?path=inputs&recursive=1"
```

Write semantics:

- `put` auto-creates parents and opens the target `O_TRUNC` — every put replaces the whole
  file. No append or chunk operation.
- Files land as `0664`, directories as `0775`; no `?mode=` parameter (unlike `/files/*` PUT).
- `put`, `mkdir`, and `delete` reset the sandbox's idle-activity clock; reads don't.
- SDK `get`/`put` default to a 5-minute timeout — TS `{ timeoutMs }`, Python `timeout` seconds.

`..` and absolute paths cannot escape the share root. Symlinks resolving inside the share work;
one escaping it returns `400` `path escapes share root (symlink)`.

Most errors come back as **plain text** — the full Go error string with syscall and absolute
host path, e.g. `404` `open /…/vms/<id>/share/a.txt: no such file or directory`, `409`
`remove /…/share/runs: directory not empty`. Only `get` on a directory is a bare `400`
`is a directory`. JSON exceptions: the `413` below and `404 sandbox_not_found`.

> **Warning — root delete:** `delete` with an empty `path` and `recursive=1` removes the whole
> share root, including everything the guest wrote. It is recreated empty on next access.

## Use the share from inside the sandbox

Guest processes read and write `/mnt/pt-share` directly — full POSIX: atomic rename, fsync,
xattrs, ACLs. The mount is attached after boot: the
host hot-plugs the fs device (`ch-remote add-fs`) and issues the `mount` as a guest exec
through the in-VM agent — custom-PID-1 images that skip the stock init still get it.

```ts
await sbx.exec(["python", "-m", "train", "--out", "/mnt/pt-share/runs/r1/"]);
```

```python
sbx.exec(["python", "-m", "train", "--out", "/mnt/pt-share/runs/r1/"])
```

Guest-side writes are **not size-capped and have no quota** — a process in the VM can fill the
host's shared disk. Nothing cleans the directory up except sandbox delete.

The attach is best-effort, and **a missing guest mount fails silently**: `share/*` routes keep
returning `200` against the host directory while guest writes to `/mnt/pt-share` stay in the
guest. If a guest-written file doesn't appear in `share/list`, probe with `exec`
`mount | grep pt-share` — `mountpoint` and `stat` can hang on a degraded share.

Custom rootfs images need virtiofs in the kernel: built in, or shipped as a plain
`/lib/modules/<kver>/kernel/fs/fuse/virtiofs.ko` (not `.ko.zst`; add `fuse.ko` there too if
FUSE isn't built in). Default templates include it.

## Stage files before boot

The `share/*` routes never need a running guest — they operate on the host-side directory
(created lazily) and return `200` on a paused or stopped sandbox. Load inputs before `start`,
collect outputs after `pause`.

```ts
await sbx.stop();
await sbx.share.put("model/weights.bin", weights);   // 200 while stopped
await sbx.start();
```

```python
sbx.stop()
sbx.share.put("model/weights.bin", weights)   # 200 while stopped
sbx.start()
```

## Lifecycle and failure modes

The directory on disk survives every transition. The share daemon does not: it is killed on
`pause` and a fresh one starts on `resume` at a new socket. A crashed daemon is respawned in
place, up to 5 times per 2 minutes, then the share runs degraded.

> **Warning — degraded after resume:** the in-guest FUSE session frequently fails to rebind to
> the new daemon after `pause`/`resume`, leaving `/mnt/pt-share` degraded until the sandbox
> reboots. Host-side `share/*` routes are unaffected — stage and collect over HTTP if you
> pause/resume often.

> **Warning — no share on warm-pool sandboxes:** sandboxes served from the warm pool boot with
> no share device (the vhost-user handshake can't be replayed across snapshot restore). If you
> need `/mnt/pt-share`, create with `skipWarmPool: true` — see
> [Stateful templates](stateful-templates.md). Python's `create()` doesn't forward the field;
> send it via `client.request()` or raw HTTP.

## Limits

| | `/share/*` (virtio-fs) | `/files/*` |
|---|---|---|
| Backing | per-sandbox shared dir | the whole guest FS |
| Size limit | 128 MiB per HTTP put (default); unbounded from inside the guest | ~16 MiB per write — larger PUTs truncate and 502 |
| Works while paused | yes (host-side dir) | no (needs running guest) |
| Path scope | `/mnt/pt-share/*` only | any guest path (`/etc/hosts`, `/root/…`) |

`POST /share/put` rejects bodies larger than `max_put_bytes` (default **128 MiB**) on the
`Content-Length` header, before reading a byte:

```json
HTTP 413
{ "error": "file too large for the share upload", "code": "payload_too_large", "max_bytes": 134217728 }
```

Chunked uploads without a `Content-Length` bypass this check and die mid-stream as an abort or
`500` — always send one. Files above the cap can't go through HTTP at all (`put` is whole-file,
no append): produce or download them from inside the guest instead. Operators raise the cap by
setting **both** `PT_SHARE_MAX_PUT_BYTES` and `PT_MAX_REQUEST_BODY_BYTES` (the former is
clamped to the latter).

## See also

- **[Exec & files](exec-files.md)** — `/files/*` for small writes to arbitrary guest paths
- **[Stateful templates](stateful-templates.md)** — warm pool mechanics and `skipWarmPool`
- **[Persistence](persistence.md)** — what survives stop/start, snapshot, archive
