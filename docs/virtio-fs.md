# virtio-fs share

Every sandbox has a virtio-fs share between the host and the guest.

```
host: <DATA_ROOT>/vms/<sbx>/share/   ◀──── /v1/sandboxes/:id/share/*
       │
       │ virtiofsd  (--socket-path=<jailDir>/virtiofs.sock --shared-dir=<…>/share)
       │
       │ CH --fs tag=dnah-share,socket=<…>/virtiofs.sock
       ▼
guest: /mnt/dnah-share            ◀──── any process in the VM reads/writes
        (mounted by dnah-init OR backstopped by invm-agent)
```

The bytes on each side are the same. A write from inside the VM is
immediately visible to the share routes on the host, and vice versa.

## Why a share

The pre-virtio-fs path was framed-JSON over vsock — every byte of a `PUT`
got serialised + base64'd to fit a JSON envelope, then re-marshalled on the
guest side. Fine for a 4 KiB config file, painful for a 200 MiB model
checkpoint or a multi-GiB training shard.

virtio-fs gives us:
- POSIX semantics (atomic rename, fsync, xattrs, POSIX ACLs)
- Zero-copy DMA between host and guest page caches
- The same dir survives `pause`/`resume` and is on disk even when the
  sandbox is stopped — staging artefacts before `/start` is a valid flow

## API

All paths are relative to the share root. Empty string = root.

| Method | Route | Body |
|---|---|---|
| `GET`    | `/v1/sandboxes/:id/share/info`               | — → `{guest_mount, sandbox_id, fs_type}` |
| `GET`    | `/v1/sandboxes/:id/share/list?path=…`        | — → `{entries:[{name,size,is_dir,mode,mtime_ms},…], path}` |
| `GET`    | `/v1/sandboxes/:id/share/stat?path=…`        | — → `{size,is_dir,mode,mtime_ms}` |
| `GET`    | `/v1/sandboxes/:id/share/get?path=…`         | — → raw bytes (`application/octet-stream`) |
| `POST`   | `/v1/sandboxes/:id/share/put?path=…`         | raw bytes → `{path, bytes}` |
| `POST`   | `/v1/sandboxes/:id/share/mkdir?path=…`       | — → `{}` |
| `DELETE` | `/v1/sandboxes/:id/share/delete?path=…&recursive=1?` | — → `{}` |

Paths are sanitised on the host side: `..` and absolute paths can't escape
the share root.

## Differences vs `/files/*`

| | `/files/*` (vsock) | `/share/*` (virtio-fs) |
|---|---|---|
| Backing | the whole guest FS | per-sandbox shared dir |
| Throughput | framed-JSON, ~50 MB/s | host page cache, ~3 GB/s |
| Works while paused | no (needs running guest) | yes (host-side dir) |
| Path scope | any path inside guest (`/etc/hosts`, `/root/…`) | only `/mnt/dnah-share/*` |
| Use for | small config writes, exec output | bulk transfer, model weights, training data, agent outputs |

`/files/*` is still the right call when you need to write to a specific
absolute path inside the guest (e.g. `/etc/nginx/conf.d/app.conf`). Use
`/share/*` for everything bulk.

## SDK

```ts
const sbx = await dn.sandboxes.create({ template: "kortix-computer", type: "ephemeral" });
await sbx.waitRunning();

// Drop a model file in.
await sbx.share.put("models/llama-3.gguf", fs.readFileSync("./local.gguf"));

// Run training in the guest; outputs land in /mnt/dnah-share/ on the host
// without going through vsock.
await sbx.exec(["python", "-m", "train", "--out", "/mnt/dnah-share/runs/r1/"]);

// Pull them back.
for (const e of (await sbx.share.list("runs/r1")).entries) {
  if (e.is_dir) continue;
  fs.writeFileSync(e.name, await sbx.share.get("runs/r1/" + e.name));
}
```

## Guest mount requires the kernel modules to be in the rootfs

The host-side `/v1/sandboxes/:id/share/*` routes work on every sandbox the
moment a virtiofsd-aware host-agent is rolled out (May 17 2026 onwards).
The guest's `/mnt/dnah-share` mount, however, requires `fuse.ko` +
`virtiofs.ko` to be present in the rootfs's `/lib/modules/<kver>/kernel/fs/fuse/`.
Templates baked **before** May 17 2026 don't have them and will silently
fall back to a non-existent `/mnt/dnah-share` directory. Re-run
`infra/scripts/build-guest-rootfs.sh` for `dnah-base`, or rebuild your
custom template, to pick up the new kernel modules.

In the meantime, every other share operation works — clients can `share.put`
and `share.get` files directly on the host-mirrored directory while the
guest's own view catches up.

## Operational

- **Process**: one `virtiofsd` per sandbox, launched by host-agent right
  before CH. Logs to `<jailDir>/virtiofsd.log`.
- **Pause/resume**: virtiofsd is killed on pause to free the socket; a fresh
  daemon is spawned at the same socket path before CH `--restore` so the
  device can reconnect. The share dir on disk survives pause untouched.
- **Flags**: `--sandbox=none --cache=auto --xattr --posix-acl`. We don't
  use `--sandbox=chroot` because the share root is already locked down at
  file-mode level (`chmod 0o775`, owned by the host-agent user).
- **Lifecycle**: killed in `stopVM` / `stopVMKeepDisk`. Survives pause +
  resume — the dir + daemon both stay.
- **Failure mode**: if `virtiofsd` fails to start (binary missing, socket
  bind error, etc.) the host-agent logs loudly and continues spawning CH
  without `--fs`. The guest sees no virtio-fs device; `mount` is a no-op
  (`mount -t virtiofs … 2>/dev/null || true`); the share routes 502 with a
  proxy error until the operator fixes the host.
- **Kernel modules**: `fuse` + `virtiofs` are pulled in by both `dnah-init`
  (modprobe) and `invm-agent` (init_module) — belt-and-suspenders for
  custom-PID-1 images that skip our init.

## Verify

```bash
verify/p3-virtiofs-share-e2e.sh   # round-trips 1 KiB + 100 MiB, checks
                                  #  - host PUT visible inside guest at /mnt/dnah-share
                                  #  - guest write visible to host GET
                                  #  - path traversal rejected (.., absolute)
                                  #  - works on paused sandbox (no vsock available)
```
