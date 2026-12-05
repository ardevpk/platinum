---
icon: Database
title: Saved profiles
description: Save a browser's login state under a name and start later browsers already signed in.
---

A saved profile stores a browser's cookies and `localStorage` under a name. Sign in once, save the profile, and start later browsers already signed in.

A profile uses Playwright's [`storageState`](https://playwright.dev/docs/auth) format. A file Playwright wrote uploads as is. A downloaded state works with `browser.newContext({ storageState })`.

| A profile holds | A profile does not hold |
| --- | --- |
| Cookies, including `httpOnly` and session cookies | `sessionStorage`, IndexedDB, service workers, cache, history |
| `localStorage` for each site that has any | |

A [full profile](#save-a-whole-profile-directory) keeps Chromium's whole profile directory instead, IndexedDB and service workers included.

## Save a login to a profile

Save a login by creating an empty profile, signing in through a running browser, and saving the browser into the profile.

1. In **Browsers**, click the running browser's row.
2. Sign in through your code, or with **Take control** in the live view.
3. Click the save icon (**Save to profile**).
4. Pick a profile, or **New profile** with a name, then click **Save**.

```ts
// POST /v1/browsers/profiles, then POST /v1/browsers/{id}/save-profile (see the curl tab).
```
```python
profile = client.browsers.profiles.create("work")
# ... sign in through the browser's CDP URL ...
saved = client.browsers.save_profile(browser["id"], profile["id"])
print(saved["cookie_count"], saved["origins"])  # 1 ['https://example.com']
```
```bash
pt api POST /v1/browsers/profiles -d '{"name": "work"}'
pt api POST /v1/browsers/brw_01.../save-profile -d '{"profile_id": "bpf_01..."}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

Saving needs a `running` browser. It replaces what the profile held. The answer shows the cookie count and the origins, never the values.

## Start a browser from a profile

Start a signed-in browser by passing `profile_id` to `create`. The state is loaded before `create` returns, so the first page you open is signed in.

1. In **Browsers**, click **New browser**.
2. Under **Profile**, pick the profile.
3. Click **Create**.

```ts
// POST /v1/browsers with "profile_id" in the body (see the curl tab).
```
```python
signed_in = client.browsers.create(profile_id=profile["id"])
```
```bash
pt api POST /v1/browsers -d '{"profile_id": "bpf_01..."}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

The state is loaded once, at start. Later changes that sites make stay in that browser only. Save the profile again to keep them.

Every browser started from one profile presents the same [fingerprint](browsers-identity.md), so sites see the same machine each time.

## Keep a profile on one machine

Sites tie a login to the device it was made on, so a saved profile is pinned to one machine.

- The first browser you save into a profile pins it. Later browsers from the profile present that platform, screen and hardware.
- A change to the default platform never moves a pinned profile.
- Profiles made before pinning existed are pinned to `linux`, the default they were used under.
- A `fingerprint.platform` on `create` wins for that browser only. The profile stays pinned to its first machine.
- An uploaded state pins nothing. The first browser saved into the profile does.

Reads show the pin as `fingerprint`, such as `{"platform": "linux"}`. It is `null` until a browser saves into the profile. Sealed profiles are pinned the same way.

## Upload or download a profile

Upload a `storageState` file into a profile, or download a profile's state.

```ts
// PUT and GET /v1/browsers/profiles/{id}/state (see the curl tab).
```
```python
import json

with open("state.json") as f:
    client.browsers.profiles.upload(profile["id"], json.load(f))
state = client.browsers.profiles.download(profile["id"])
```
```bash
pt api PUT /v1/browsers/profiles/bpf_01.../state -d @state.json
pt api /v1/browsers/profiles/bpf_01.../state > state.json
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" --data-binary @state.json
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" -o state.json
```

An upload replaces what the profile held.

## Save a whole profile directory

Many web apps keep their login in IndexedDB or a service worker, which a storage-state profile does not hold. A full profile keeps Chromium's whole profile directory.

| A full profile holds | A full profile does not hold |
| --- | --- |
| Cookies with an expiry, including `httpOnly` cookies | Session cookies, which Chromium keeps only in memory |
| `localStorage`, IndexedDB, and service worker registrations | Caches, GPU and shader caches, and crash reports |
| Saved passwords and autofill data | The service worker Cache API storage, unless you keep it |
| Preferences, site permissions, HSTS state, and history | Open tabs |

Create a profile with `format: "full"`, then save a running browser into it.

```ts
// POST /v1/browsers/profiles with "format": "full", then POST /v1/browsers/{id}/save-profile (see the curl tab).
```
```python
# POST /v1/browsers/profiles with "format": "full", then POST /v1/browsers/{id}/save-profile (see the curl tab).
```
```bash
pt api POST /v1/browsers/profiles -d '{"name": "work", "format": "full"}'
pt api POST /v1/browsers/brw_01.../save-profile -d '{"profile_id": "bpf_01...", "format": "full"}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work", "format": "full"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'", "format": "full"}'
```

A full save copies the directory while Chromium is stopped. Chromium closes cleanly first, so its databases are consistent. It then starts again on the same profile, usually within a second or two. Open tabs close and CDP connections drop, and the answer says so with `chromium_restarted: true`. Reconnect with the same CDP URL.

Send `service_worker_cache: true` to keep the service worker Cache API storage too. An empty profile of either format takes the format of its first save or upload.

Start a browser from a full profile with `profile_id`, as with any profile. The directory is unpacked into the new browser before `create` returns. A profile written by a newer Chromium never loads into an older one: that create fails with `409 profile_chromium_newer` before any browser is made.

Reads of a full profile show `format: "full"` and its current version in `archive`. `cookie_count`, `origins`, and `state_bytes` are `0`.

### Roll back to an earlier version

Each full save or upload adds a version. A profile keeps its last 3 versions, the current one included. Make any kept version current again.

```ts
// GET /v1/browsers/profiles/{id}/versions and POST /v1/browsers/profiles/{id}/rollback (see the curl tab).
```
```python
# GET /v1/browsers/profiles/{id}/versions and POST /v1/browsers/profiles/{id}/rollback (see the curl tab).
```
```bash
pt api /v1/browsers/profiles/bpf_01.../versions
pt api POST /v1/browsers/profiles/bpf_01.../rollback -d '{"version": 2}'
```
```curl
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/versions" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/rollback" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"version": 2}'
```

Two browsers can save into one profile at the same time. Each save becomes its own version, and the last to finish is current. Nothing merges them, so save from one browser per profile at a time.

### Upload or download a full profile

A full profile's archive is a tar of a Chromium user-data-dir, compressed with zstd. An upload adds a version.

```ts
// PUT and GET /v1/browsers/profiles/{id}/archive (see the curl tab).
```
```python
# PUT and GET /v1/browsers/profiles/{id}/archive (see the curl tab).
```
```bash
# PUT and GET /v1/browsers/profiles/{id}/archive (see the curl tab).
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/archive" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/zstd" --data-binary @profile.tar.zst
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/archive" -H "Authorization: Bearer $PT_TOKEN" -o copy.tar.zst
```

To archive a local Chromium or Playwright profile, close the browser first. Then archive the directory's contents, not the directory itself.

```bash
tar -C ~/playwright-profile -cf - . | zstd -o profile.tar.zst
```

With Playwright, the directory is the `userDataDir` you pass to `launchPersistentContext`. Chromium must have run on it once, so it holds a `Last Version` file.

Every archive is checked before it is kept. It may hold only regular files and directories, under relative paths. Links, device files, and paths outside the directory fail with `400 archive_invalid`. Compress with zstd at level 19 or lower, without `--long` or `--ultra`. An archive is at most 256 MiB, and 1 GiB unpacked. An upload through `api.platinum.dev` carries at most 100 MiB, so save a larger profile from a browser instead.

Cookies and passwords travel only in a profile from Linux Chromium with `--password-store=basic`, which Playwright uses on Linux by default. Desktop Chrome on macOS keeps its key in the Keychain, and on Windows the key is bound to the machine. Such a profile loads, but its cookies and saved passwords cannot be read. Sign in inside a Platinum browser instead, then save it.

Downloading an archive needs `browsers:write`. No key can download a sealed full profile, an admin key included.

## List and delete profiles

List your profiles, or delete one.

```ts
// GET /v1/browsers/profiles and DELETE /v1/browsers/profiles/{id} (see the curl tab).
```
```python
rows = client.browsers.profiles.list()["rows"]
client.browsers.profiles.delete(profile["id"])  # {'id': 'bpf_01…', 'deleted': True}
```
```bash
pt api /v1/browsers/profiles
pt api DELETE /v1/browsers/profiles/bpf_01...
```
```curl
curl "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Deleting a profile does not change browsers already started from it.

## Seal a profile

A sealed profile keeps its state inside Platinum. Browsers still start from it, and saves and uploads still replace it. No API key can download its state, an admin key included.

Seal a profile when you create it, or seal it later. Sealing is permanent.

```ts
const sealed = await client.browsers.profiles.create("user-123", { exportable: false });
await client.browsers.profiles.update(profile.id, { exportable: false });
```
```python
sealed = client.browsers.profiles.create("user-123", exportable=False)
client.browsers.profiles.update(profile["id"], exportable=False)
```
```bash
pt browser profile create user-123 --sealed
pt browser profile seal bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "user-123", "exportable": false}'
curl -X PATCH "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"exportable": false}'
```

Reads show a sealed profile with `exportable: false`. A download fails, and the audit log records each refusal.

Sealing stops downloads through the API only. Code that drives a browser started from the profile can still read its cookies over CDP, unless the browser uses [restricted CDP](browsers.md#restricted-cdp).

## Keep profiles safe

A saved profile is a credential. Its session cookies can sign in without a password or a second factor.

- Profiles are stored encrypted.
- Each version of a full profile has its own key, sealed with Platinum's key. Deleting a profile deletes its archives and their keys.
- Every save, upload, and download is recorded in the [audit log](audit.md).
- A `browsers:read` key sees profile metadata only. Reading the state needs `browsers:write`.
- No key can download a [sealed profile](#seal-a-profile).
- Keep downloaded state files out of source control.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The uploaded state is not a valid `storageState`. |
| `archive_invalid` | 400 | The archive is not a usable profile archive. The message says why. |
| `forbidden` | 403 | Downloading the state needs `browsers:write`. |
| `profile_sealed` | 403 | The profile is sealed. No key can download its state. |
| `not_found` | 404 | No such profile in your organization. A create with an unknown `profile_id` fails before any browser is made. |
| `browser_not_running` | 409 | `save-profile` needs a `running` browser. |
| `name_taken` | 409 | A profile with that name already exists in your organization. |
| `profile_format_mismatch` | 409 | The call needs the other format. A state profile has no archive, and a full profile has no state. |
| `profile_chromium_newer` | 409 | A newer Chromium wrote the full profile than the browser runs. It never loads into an older one. |
| `profile_sealed` | 409 | A sealed profile cannot be made exportable again. |
| `payload_too_large` | 413 | The state is over 4 MiB, or a full profile's archive is over its limit. |
| `profile_archive_busy` | 429 | Your organization already runs 2 archive uploads or full saves on this API node. Retry after `Retry-After` seconds. |
| `browser_profile_load_failed` | 502 | The state could not be loaded into the new browser. No browser is left behind. |
| `browser_profile_save_failed` | 502 | The browser's state could not be read. The profile is unchanged. |
| `profile_storage_unavailable` | 503 | Full profiles need object storage, which cannot be reached. Storage-state profiles still work. |
