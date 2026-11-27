---
icon: HardDrive
title: Volumes
description: Persistent, versioned disks you mount into sandboxes, or read and write through the API without one.
---

A volume is a named, persistent disk that outlives any sandbox. Mount it into many sandboxes, read and write its files from the API, and roll it back to an earlier version. Manage volumes in the [dashboard](https://www.platinum.dev/dashboard#volumes) or with the calls below.

## Create or open a volume

A volume's type is fixed when you create it:

- **`sharedfs`** (the default): one live file system. Every mount sees the others' writes within moments. Use it when sandboxes must share work live.
- **`block`**: each mount works on its own copy, shared through [commits](#commit-and-pull). Pass `type: "block"`.

Both types keep history. `create` fails with `volume_exists` when the name is taken. `open` returns the volume with that name, or creates a `block` volume.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const shared = await client.volumes.create("models");                     // sharedfs
const disk = await client.volumes.create("builds", { type: "block" });    // block
const vol = await client.volumes.open("data");                            // get, or create a block volume
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
shared = client.volumes.create("models")                  # sharedfs
disk = client.volumes.create("builds", type="block")      # block
vol = client.volumes.open("data")                         # get, or create a block volume
```
```bash
pt vol create models
pt vol create builds --type block
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "models"}'
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "builds", "type": "block"}'
curl -X PUT "$PT_API_URL/v1/volumes/data" -H "Authorization: Bearer $PT_TOKEN"
```

When no host can serve shared volumes, a create without a type makes a `block` volume.

### Use a temporary volume

A temporary volume is deleted when your code is done with it, or about 10 minutes after your process dies.

```ts
await using scratch = await client.volumes.temp();
```
```python
with client.volumes.temp() as scratch:
    ...
```

`list` hides temporary volumes unless you pass `includeTemporary: true` (`include_temporary=True`, `--all`).

## List, rename, and delete volumes

```ts
for await (const v of client.volumes.list()) console.log(v.name, v.logicalBytes);
const v = await client.volumes.get("data");
await client.volumes.rename("data", "data-v2");
await client.volumes.delete("data-v2");
```
```python
for v in client.volumes.list():
    print(v.name, v.logical_bytes)
v = client.volumes.get("data")
client.volumes.rename("data", "data-v2")
client.volumes.delete("data-v2")
```
```bash
pt vol list
pt vol info data
pt vol rename data data-v2
pt vol delete data-v2
```
```curl
curl "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN"
curl -X PATCH "$PT_API_URL/v1/volumes/data" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-v2"}'
curl -X DELETE "$PT_API_URL/v1/volumes/data-v2" -H "Authorization: Bearer $PT_TOKEN"
```

Delete removes the files and the history. It fails with `volume_busy` while a sandbox has the volume mounted. Pass `missingOk: true` (`missing_ok=True`, `--missing-ok`) to succeed when the volume is already gone.

## Mount volumes when you create a sandbox

Pass `volumes`, keyed by mount path. A value is a volume, its name, or a spec narrowed with `subdir()` and `readOnly()`. Mounts are ready before your code starts. The template must support volumes: build one from any image with `pt template build my-template --image ubuntu:24.04 --wait` ([Templates](templates.md)).

```ts
const users = await client.volumes.open("users");
const sbx = await client.sandboxes.create(
  {
    template: "my-template",
    volumes: {
      "/data": vol,                                    // read/write
      "/home/app": users.subdir("/users/42"),          // one directory of a volume
      "/models": (await client.volumes.get("models")).readOnly(),
    },
  },
  { waitForRunning: true },
);
```
```python
users = client.volumes.open("users")
sbx = client.sandboxes.create(
    template="my-template",
    volumes={
        "/data": vol,                                  # read/write
        "/home/app": users.subdir("/users/42"),        # one directory of a volume
        "/models": client.volumes.get("models").read_only(),
    },
    wait_for_running=True,
)
```
```bash
pt sandbox create -t my-template -v data:/data -v users:/home/app:subdir=/users/42 -v models:/models:ro
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "my-template", "volumes": {
        "/data": {"volume": "data"},
        "/home/app": {"volume": "users", "subdir": "/users/42"},
        "/models": {"volume": "models", "read_only": true}}}'
```

| Option | Default | What it does |
|---|---|---|
| `subdir` | whole volume | Mounts one directory as the root. Created if missing. |
| `read_only` | `false` | Writes fail. A pull still brings in new commits. |
| `required` | `true` | `false` makes the mount [optional](#optional-mounts). |

A mount path is absolute, is not `/`, and is not under `/bin`, `/boot`, `/dev`, `/etc`, `/lib`, `/lib64`, `/proc`, `/root`, `/run`, `/sbin`, `/sys`, `/usr`, or `/var`. Paths on one sandbox must not overlap. Many sandboxes can mount one volume at once.

### Optional mounts

By default, a mount that fails fails the create. Mark it `required: false` (`.optional()` in the SDKs, `:optional` in the CLI) and the sandbox starts without it while the platform holds the mount:

- `state: "pending"`: the cause can clear on its own. Retries back off from 2 s to 5 minutes.
- `state: "failed"`: the cause is in the data or the request. It retries on the volume's next commit.

```ts
const sbx = await client.sandboxes.create({
  template: "my-template",
  volumes: { "/drives/company": drive.subdir("/Company").optional(), "/work": work },
}, { waitForRunning: true });
```
```bash
pt sandbox create -t my-template -v drive:/drives/company:subdir=/Company:optional -v work:/work
```

Nothing is at the mount path until its `state` becomes `mounted`. A held mount has a `code` and an `error` that explains it. Watch it with `sbx.volumes.list()` or the `sandbox.volume_mount_updated` webhook. A mount whose volume is missing or in another region is listed in `volume_mount_failures` instead.

## Attach and detach on a running sandbox

`attach` waits up to 30 seconds and returns the mount. A slower mount comes back `pending`.

```ts
const scratch = await client.volumes.open("scratch");
const mount = await sbx.volumes.attach("/scratch", scratch);
const mounts = await sbx.volumes.list();
await sbx.volumes.detach("/scratch");                  // commits first
```
```python
mount = sbx.volumes.attach("/scratch", client.volumes.open("scratch"))
mounts = sbx.volumes.list()
sbx.volumes.detach("/scratch")                         # commits first
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/_" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"volume": "scratch", "mount_path": "/scratch", "read_only": false}'
curl "$PT_API_URL/v1/sandboxes/$SBX/volumes" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Pass `commit: false` to detach without committing. Detach fails with `volume_busy` while files are open on the mount.

## Commit and pull

On a `block` volume, each mount is a private working copy. Writes stay in the sandbox until a commit makes them durable. Commits happen on their own: about every 5 seconds while a mount has changes, on `sync` or `fsync`, and when the sandbox stops, pauses, or is deleted, or the mount is detached.

The volume's `sync_mode` decides how other sandboxes' commits reach a mount:

- `drive` (the default): each new commit is written into the mount within seconds.
- `git`: only when you pull. The mount never changes under a running program.

### Commit or pull now

`commit()` returns once the changes are durable. `pull()` commits your pending changes, then moves the mount to the volume's latest version.

```ts
const r = await sbx.volumes.get("/data").commit();
console.log(r.commit_id, r.overwritten);
const p = await sbx.volumes.get("/data").pull();
console.log(p.mounted_commit_id);
```
```python
r = sbx.volumes.get("/data").commit()
print(r["commit_id"], r["overwritten"])
p = sbx.volumes.get("/data").pull()
print(p["mounted_commit_id"])
```
```bash
pt vol commit $SBX:/data
pt vol pull $SBX:/data
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/commit" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/pull" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Inside the sandbox:

```bash
pt-vol commit /data     # returns once the commit is durable
pt-vol pull /data       # moves the mount to the latest version
pt-vol status /data     # mount state and uncommitted bytes
```

`pt-vol` exits `0` on success, `2` when the mount is busy, `3` on failure, and `4` when the path is not on a volume. Add `--json` for machine-readable output.

A mount read carries `stale: true` when the volume has a commit the mount does not show yet.

### When two sandboxes change the same files

Commits merge file by file. The last commit to land wins each file it changed.

- Files you did not touch are kept.
- If you change a file another commit also changed, your version wins and is listed in `overwritten`. A `drive` volume keeps the other version as a conflict copy.
- If you change a file another commit deleted, your file comes back (`resurrected`).
- If you delete a file another commit changed, their version stays (`skipped`).

Replaced versions stay in history. There are no locks across sandboxes, so give each writer its own files or `subdir`.

## Work with files without a sandbox

`vol.files` reads and writes a volume directly. On a `block` volume, each change is one commit.

```ts
await vol.files.write("/config.json", JSON.stringify({ debug: true }));
const text = await vol.files.readText("/config.json");
const head = await vol.files.readBytes("/config.json", { range: { offset: 0, length: 4096 } });
const entries = await vol.files.list("/", { recursive: true });
const st = await vol.files.stat("/config.json");

await vol.files.copy("/config.json", "/backup/config.json");
await vol.files.move("/backup", "/archive/backup");
await vol.files.remove("/archive", { recursive: true });
```
```python
vol.files.write("/config.json", '{"debug": true}')
text = vol.files.read_text("/config.json")
head = vol.files.read("/config.json", offset=0, length=4096)
entries = vol.files.list("/", recursive=True)
st = vol.files.stat("/config.json")

vol.files.copy("/config.json", "/backup/config.json")
vol.files.move("/backup", "/archive/backup")
vol.files.remove("/archive", recursive=True)
```
```bash
pt vol cp ./config.json data:/config.json
pt vol cat data:/config.json
pt vol ls data:/ -r
pt vol cp data:/config.json data:/backup/config.json
pt vol mv data:/backup data:/archive/backup
pt vol rm -r data:/archive
```
```curl
curl -X PUT "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @config.json
curl "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/volumes/data/files?path=/&recursive=true" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/volumes/data/files?path=/archive&recursive=true" -H "Authorization: Bearer $PT_TOKEN"
```

`write` replaces an existing file unless you pass `overwrite: false`. `copy` and `move` need `overwrite: true` to replace one. Pass `at` (a commit id or tag) to read an earlier version.

### Upload a directory

`upload` sends many files in one call. Data the volume already holds is not sent again.

```ts
const r = await vol.files.upload((up) => {
  up.dir("./dataset", "/dataset");
  up.file("./model.bin", "/models/model.bin");
}, { overwrite: true });
console.log(r.files, r.uploaded_bytes);
```
```python
with vol.files.upload(overwrite=True) as up:
    up.dir("./dataset", "/dataset")
    up.file("./model.bin", "/models/model.bin")
print(up.result["files"], up.result["uploaded_bytes"])
```
```bash
pt vol cp -r --overwrite ./dataset data:/dataset
pt vol cp ./model.bin data:/models/model.bin
pt vol cp -r data:/dataset ./dataset-copy
```

Without `overwrite`, an upload that would replace a file fails with `path_exists`. Symlinks are skipped. `write` switches to an upload above 64 MiB.

## Browse history, tag, restore, and fork

Every commit is a version of the whole volume.

```ts
const { commits } = await vol.history({ limit: 20 });
await vol.tag("before-migration");                    // tags head
await vol.restore("before-migration");                // new commit, nothing is lost
const copy = await vol.fork("data-experiment", { at: "before-migration" });
```
```python
commits = vol.history(limit=20)["commits"]
vol.tag("before-migration")                           # tags head
vol.restore("before-migration")                       # new commit, nothing is lost
copy = vol.fork("data-experiment", at="before-migration")
```
```bash
pt vol log data
pt vol tag data before-migration
pt vol restore data before-migration
pt vol fork data data-experiment --at before-migration
```
```curl
curl "$PT_API_URL/v1/volumes/data/commits?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl -X PUT "$PT_API_URL/v1/volumes/data/tags/before-migration" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'
curl -X POST "$PT_API_URL/v1/volumes/data/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"to": "before-migration"}'
curl -X POST "$PT_API_URL/v1/volumes/data/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-experiment", "at": "before-migration"}'
```

- **`restore`** adds a new commit that matches the one you name.
- **`fork`** creates a new, independent volume from any commit, instantly, whatever its size.
- **`tag`** points a name at a commit (head by default). A tagged commit is kept until you `untag` it.

History keeps the newest 50 commits and the last 7 days, thinned to one per 10 minutes after an hour. Tag a version to keep it longer.

[KDRIVE](https://kdrive.platinum.dev) is a versioned drive built on these calls ([source](https://github.com/kortix-ai/kdrive)).

## Connect your own bucket

A connected bucket fills a volume from objects under a prefix (import) and copies files you change back to the bucket (export). Supported: Amazon S3, Cloudflare R2, Google Cloud Storage (HMAC keys), Tigris, and any https S3 endpoint.

```ts
const vol = await client.volumes.create("datasets", {
  source: { provider: "aws", bucket: "my-bucket", prefix: "train/", region: "eu-west-1", accessKeyId, secretAccessKey },
});
await vol.syncSource("export");                       // or "import"
const s = await vol.source();                         // state, last_run, conflicts
await vol.disconnectSource();
```
```python
# The Python SDK does not connect buckets. Use the TypeScript SDK, the CLI or the REST API.
```
```bash
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
pt vol create datasets --bucket my-bucket --prefix train/ --region eu-west-1
pt vol source sync datasets --export
pt vol source show datasets
pt vol source disconnect datasets
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "datasets", "source": {"provider": "aws", "bucket": "my-bucket", "prefix": "train/", "region": "eu-west-1",
       "access_key_id": "'"$AWS_ACCESS_KEY_ID"'", "secret_access_key": "'"$AWS_SECRET_ACCESS_KEY"'"}}'
curl -X POST "$PT_API_URL/v1/volumes/datasets/source/sync" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"direction": "export"}'
curl "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN"
```

- Keys are stored encrypted and never returned. To rotate them, disconnect and connect again. Import needs `s3:ListBucket` and `s3:GetObject`. Export also needs `s3:PutObject`.
- A sync copies what changed since the last run. Deletes are never copied. A file changed on both sides is a conflict and is left alone.
- One run at a time per volume (`source_busy`), of at most 10,000 objects and 10 GiB (`source_too_large`).
- Endpoints must be https on public addresses (`source_endpoint_not_allowed`). Other errors: `source_access_denied`, `source_bucket_not_found`, `source_unreachable`.

## Find out why a volume is stuck

`health()` says whether writes, commits, or detaches are waiting on something, and on what. It changes nothing.

```ts
const h = await vol.health();
console.log(h.status, h.reason);        // "stuck" "gateway_lock_held"
for (const r of h.reasons) console.log(r.code, r.message);
```
```python
h = vol.health()
print(h["status"], h["reason"])
for r in h["reasons"]:
    print(r["code"], r["message"])
```
```curl
curl "$PT_API_URL/v1/volumes/data/health" -H "Authorization: Bearer $PT_TOKEN"
```

`status` is `ok`, `degraded` (writes still land), or `stuck`. `reasons` lists every finding, worst first, each with a `code` and a `message`.

## Limits

| Limit | `free` | `t1` | `t2` and up |
|---|---|---|---|
| Volumes per organization | 3 | unlimited | unlimited |
| Size of one volume | 10 GiB | grows to 1 TiB | grows to 1 TiB |
| Stored data per organization, history included | 120 GiB | 2,000 GiB | 10,000 GiB |
| Commits per minute, per mount | 30 | 120 | 600 |
| `block` volume mounts per sandbox | 8 | 8 | 8 |
| Volume mounts per sandbox, any type | 64 | 64 | 64 |

On `t1` and up, a volume starts at 100 GiB and grows on its own, through 250 GiB and 500 GiB, to 1 TiB. It grows at a writable mount when it is at least half full and no other sandbox has it mounted writable. It never shrinks. Its current size is `size_limit_bytes`.

Every tier allows 100 tags per volume, 4 uploads in progress per organization, and 64 MiB per REST `write`. A volume stores at most 4 times its size, history included. A full volume behaves like a full disk. Commits past the rate limit wait their turn. Read your limits with `client.volumes.limits()` or `pt vol limits`.

## Errors

The SDKs raise a matching class for each `code` (`VolumeBusyError`, `QuotaExceededError`, and so on).

| Code | Status | Meaning |
|---|---|---|
| `volume_not_found` | 404 | No volume has that name or id. |
| `volume_exists` | 409 | The name is taken. Names ignore case. |
| `sharedfs_unsupported` | 422 | Pull, copy, and upload do not apply to a `sharedfs` volume. |
| `sharedfs_unavailable` | 503 | No host serves shared volumes now. Retry, or pass `type: "block"`. |
| `volume_busy` | 409 | Files are open on the mount (`holders`), or the volume is mounted (`mounts`). |
| `quota_exceeded` | 403 | A limit was hit. `limit` names it. |
| `read_only_mount` | 409 | A read-only mount cannot commit. |
| `path_exists` | 409 | The destination or mount path is taken. |
| `path_not_found` | 404 | Nothing is at that path and version. |
| `not_a_file`, `not_a_directory` | 409 | The path, a parent, or a `subdir` is the wrong kind of entry. |
| `directory_not_empty` | 409 | Pass `recursive: true` to remove it. |
| `ext4_feature_unsupported` | 409 | A sandbox turned on ext4 `inline_data`, `encrypt`, or `casefold`. |
| `sub_path_too_large` | 422 | The write would take a mounted `subdir` past `sub_path_max_bytes`. |
| `commit_failed` | 503 | The commit or pull did not finish. Your changes are kept. Retry. |
| `template_lacks_volume_support` | 409 | The template predates volumes. Build a new one. |
| `sandbox_not_running` | 409 | Attach, commit, and pull need a running sandbox. |
| `insufficient_scope` | 403 | The key lacks `volumes:read` or `volumes:write`. |
| `payload_too_large` | 413 | A REST `write` was over 64 MiB. Use the SDK or `pt vol cp`. |
| `rate_limited` | 429 | Four uploads are already in progress. |
| `conflict` | 409 | The sandbox cannot mount this volume now. Stop and start it, then attach again. |

## See also

- **[Sandboxes](sandboxes.md)**: create options and lifecycle
- **[Snapshots](snapshots.md)**: point-in-time copies of a sandbox's own disk
- **[CLI](cli.md#manage-volumes)**: every `pt vol` command
- **[API reference](/docs/api)**: full request and response shapes
