---
icon: FolderTree
title: Filesystem
description: Read, write, list, search, and watch files inside a running sandbox over HTTP.
---

Read, write, search, and watch files inside a running sandbox over HTTP. No SSH or network setup is needed. Paths are absolute paths inside the sandbox.

## Read and write

```ts
await sbx.files.write("/workspace/app.py", "print('hello')");
const buf = await sbx.files.read("/workspace/app.py");
```

```python
sbx.files.write("/workspace/app.py", b"print('hello')")
data = sbx.files.read("/workspace/app.py")
```

```bash
pt sandbox cp ./app.py $ID:/workspace/app.py
pt sandbox cp $ID:/workspace/app.py ./app.py
```

```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py&mode=0755" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @app.py
curl "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py" \
  -H "Authorization: Bearer $PT_TOKEN" -o app.py
```

- A write creates parent directories and replaces the whole file. There is no append and no batch upload: send one file per call.
- One write carries up to 100 MiB. One read returns up to 256 MiB. See [Limits](#limits).
- Downloads stream, so read the body instead of relying on `Content-Length`. Ranged reads report the full size in `X-Total-Bytes` and EOF in `X-PT-EOF`.

## List, stat, mkdir

```ts
const entries = await sbx.files.list("/workspace");
const st = await sbx.files.stat("/workspace/app.py");
const there = await sbx.files.exists("/workspace/app.py");
await sbx.files.mkdir("/workspace/data");
```

```python
entries = sbx.files.list("/workspace")
st = sbx.files.stat("/workspace/app.py")
there = sbx.files.exists("/workspace/app.py")
sbx.files.mkdir("/workspace/data")
```

```bash
pt sandbox fs ls $ID /workspace
pt sandbox fs stat $ID /workspace/app.py
pt sandbox fs mkdir $ID /workspace/data
```

```curl
curl "$PT_API_URL/v1/sandboxes/$ID/files/list?path=/workspace" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$ID/files/stat?path=/workspace/app.py" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/files/mkdir?path=/workspace/data" -H "Authorization: Bearer $PT_TOKEN"
```

`exists` returns a boolean and does not throw. Over REST, use `stat`: a `404` means the path does not exist.

## Delete

A non-empty directory needs `recurse`. The API refuses to delete `/`.

```ts
await sbx.files.delete("/tmp/junk");
await sbx.files.delete("/tmp/junkdir", { recurse: true });
```

```python
sbx.files.delete("/tmp/junk")
sbx.files.delete("/tmp/junkdir", recurse=True)
```

```bash
pt sandbox fs rm $ID /tmp/junk
pt sandbox fs rm $ID /tmp/junkdir -r
```

```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/files?path=/tmp/junkdir&recurse=true" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Search and replace

`find` matches filename globs, as `find -name` does. `grep` returns one `file:line:content` line per match. In `replace`, `find` is a regular expression, so escape metacharacters to match them literally. `/` needs no escaping.

```ts
const files = await sbx.files.find("/workspace", "*.py");
const hits  = await sbx.files.grep("/workspace", "TODO");
await sbx.files.replace("/workspace", "TODO", "DONE", { glob: "*.py" });
```

```python
files = sbx.files.find("/workspace", "*.py")
hits = sbx.files.grep("/workspace", "TODO")
sbx.files.replace("/workspace", "TODO", "DONE", glob="*.py")
```

```bash
pt sandbox fs find $ID '*.py' --path /workspace
pt sandbox fs grep $ID TODO --path /workspace
pt sandbox fs replace $ID TODO DONE --path /workspace --glob '*.py'
```

```curl
curl "$PT_API_URL/v1/sandboxes/$ID/files/find?path=/workspace&pattern=*.py&max=500" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$ID/files/grep?path=/workspace&pattern=TODO&max=500" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/files/replace" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"path": "/workspace", "find": "TODO", "replace": "DONE", "glob": "*.py"}'
```

For large trees, run ripgrep with [exec](exec.md) if your template ships it.

## Watch for changes

`watch` streams file-change events under a path as Server-Sent Events. `ready` fires once the watcher is armed, and only later changes are reported. The stream ends after `max_seconds`, so reconnect to keep watching.

```ts
for await (const ev of sbx.files.watch("/workspace", { maxSeconds: 300 })) {
  if (ev.event === "change") console.log(ev.data.path);
}
```

```python
for ev in sbx.files.watch("/workspace", max_seconds=300):
    if ev["event"] == "change":
        print(ev["data"]["path"])
```

```bash
pt sandbox fs watch $ID /workspace --max-seconds 300
```

```curl
curl -N "$PT_API_URL/v1/sandboxes/$ID/files/watch?path=/workspace&interval_ms=1000&max_seconds=300" \
  -H "Authorization: Bearer $PT_TOKEN"
```

The stream is best-effort. It does not report deletions, and a change in the same second as a poll can slip by. Consume it server-side: a browser `EventSource` cannot send the auth header.

## Browse from the dashboard

The sandbox view in the [dashboard](https://www.platinum.dev/dashboard#sandboxes) has a **Files** tab to browse, upload, and download.

## Limits

| Limit | Value |
|---|---|
| Upload (`PUT /files`) | 100 MiB per request on `api.platinum.dev`, which answers a larger body with an HTML `413`. The API's own cap is 128 MiB less 4 KiB (`413 payload_too_large`, limit in `max_bytes`). Nothing is written either way. |
| Download (`GET /files`) | 256 MiB per request. A larger file gets `413 file_too_large` with its `size` and `max_bytes`. Read it in ranges with `offset` and `limit`, up to 50 MiB each. |
| stat, list, find, grep replies | 16 MiB per call. A larger listing gets `413 list_too_large`, a larger `find` or `grep` result `413 reply_too_large`. |
| `max` on find / grep | Default 500, max 5000. |
| Timeouts | find 15 s, grep 30 s, replace 60 s. |
| `watch` | `path` default `/workspace`. `interval_ms` 500–10000 (default 1000). `max_seconds` 5–3600 (default 300). |

For files past the upload limit, download them from inside the sandbox through [exec](exec.md), or put them on a [volume](volumes.md) and mount it. `pt-base` has no `curl` or `wget`. Use Python: `python3 -c "import urllib.request as u; u.urlretrieve('https://…', '/root/big.bin')"`.

File calls reset the auto-stop idle timer, so steady traffic keeps a sandbox running.

## Reference

| Detail | Behavior |
|---|---|
| Sandbox state | Must be `running`, else `409 sandbox_not_running`. |
| Paths | `..` segments and NUL bytes return `400`. |
| Non-empty delete without `recurse` | `409 directory_not_empty` |
| Delete of `/` (also `//`, `/.`) | `400 root_delete_refused` |
| A file where a directory is needed (PUT or mkdir) | `409 not_a_directory` |
| A directory where a file is needed (PUT) | `409 not_a_file` |
| A read of a directory, or a list of a file | `404 not_found` |
| Listing over 16 MiB | `413 list_too_large`. List a subdirectory, use `find` with `max`, or write `ls` output to a file and download it. |
| Guest disk full (PUT or mkdir) | `507 disk_full`. Free space, or grow the disk with `POST /v1/sandboxes/:id/resize {"disk_gb": …}`. |
| Write response | `{ ok, size, mode }`, with `mode` in octal. |
| Read response | Bytes, with the octal mode in the `x-pt-mode` header. |
| `mode` on PUT | Octal (`0755`), HTTP only. Applied exactly. Without it, a new file is `0644` and an existing file keeps its mode. Invalid or over `7777`: `400 invalid_mode`. |
| `mode` on mkdir | Octal, HTTP only, default `0755`. |
| `stat` response | `{ ok, size, mode, mtime, is_dir }`. `mode` is decimal (493 = `0755`), `mtime` is unix ms. |
| `replace` response | `{ ok, stdout, stderr }`, with no per-file count. A failed `sed` is `422 replace_failed` with its output. |
| `change` event | `{ ts, type, path }`. `ts` is unix seconds. `type` is `file`, `dir`, `link`, or `other`. |

Exact schemas are in the [API reference](/docs/api).

## See also

- **[Exec](exec.md)**: run commands and code
- **[Volumes](volumes.md)**: storage that outlives a sandbox
