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

## Name a profile by your own id

Give a profile your own id for it, such as the id of your user's account, with `external_id`. The id is unique in your organization. A create that names an `external_id` your organization already has returns that profile. So a create you retry after a lost answer never makes a second profile.

`external_id` is enabled per organization. Without it, any request that sends `external_id` answers 403 `browser_accounts_not_enabled`.

```ts
const profile = await client.browsers.profiles.create(null, { external_id: "acct_123", exportable: false });
console.log(profile.created); // true; false when acct_123 already had a profile
const found = await client.browsers.profiles.findByExternalId("acct_123");
await client.browsers.profiles.update(profile.id, { external_id: null });
```
```python
profile = client.browsers.profiles.create(external_id="acct_123", exportable=False)
print(profile["created"])  # True; False when acct_123 already had a profile
found = client.browsers.profiles.find_by_external_id("acct_123")
client.browsers.profiles.update(profile["id"], clear_external_id=True)
```
```bash
pt api POST /v1/browsers/profiles -d '{"external_id": "acct_123", "exportable": false}'
pt api "/v1/browsers/profiles?external_id=acct_123"
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"external_id": "acct_123", "exportable": false}'
curl "$PT_API_URL/v1/browsers/profiles?external_id=acct_123" -H "Authorization: Bearer $PT_TOKEN"
```

| Call | Answer |
| --- | --- |
| Create with a new `external_id` | 201, the new profile with `created: true`. Without a `name`, the profile is named after the id. |
| Create with an `external_id` you already have | 200, that profile as it is, with `created: false`. Nothing else in the body is applied. |
| Several creates of one new `external_id` at once | One profile. Each create returns its id. |
| `GET /v1/browsers/profiles?external_id=` | The one profile with that id, or no rows. |
| `PATCH` with `external_id` | Sets it, or clears it with `null`. An id another profile has answers 409 `external_id_taken` with that profile's `profile_id`. |

An `external_id` is 1 to 128 of `A-Z a-z 0-9 _ . : @ = + -`. Give a `name` too when the id is over 64 characters. Reads show `external_id`, or `null`.

## Run one profile per user account

A platform that signs in to sites for its users can keep each user's account as one sealed profile, named by the user's account id. `exclusive`, `usage.final` and `include=browser` below are enabled per organization with `external_id`.

1. **Create the account's profile.** `create` with `external_id` and `exportable: false`.
2. **Let the person sign in.** Create a browser from the profile with `cdp_access: "restricted"` and the [managed proxy](browsers-identity.md#use-the-managed-residential-proxy). Mint a `drive` [live link](browsers-manage.md#share-a-live-view) and embed its page. Open the site's sign-in page with `Page.navigate` or `Target.createTarget` on the link's `cdp_url`. When the person is done, `save-profile`, then delete the browser.
3. **Run an agent as the account.** Create a browser from the profile, with the same proxy `country`. Hand the agent its CDP URL. Save the profile before you delete the browser.
4. **Keep one browser per account.** Create each browser from the profile with `exclusive: true`. Until that browser is deleted, paused or not, any other create from the profile answers 409 `profile_in_use` with the holder's `browser_id`. The profile shows the holder as `exclusive_browser_id`.
5. **Bill the account.** Tag each browser with the account id in `metadata`. After the delete, poll `GET /v1/browsers/{id}` until `usage.final` is `true`, then bill its `running_seconds` and `residential_bytes`. Or read the charges themselves from `GET /v1/billing/events?include=browser`: each charge of a browser's sandbox carries `browser` with its `id`, `metadata` and `profile_id`.
6. **Show what the account used.** `GET /v1/browsers/profiles/{id}/usage` adds up the bytes of every browser started from the profile, deleted ones included (see below).

Browsers started from one profile with the same proxy `country` leave from the same residential address, while the provider keeps that address online. Sites see the same network place and the same [fingerprint](browsers-identity.md) at each sign-in.

A deleted browser's `usage` keeps growing for a short while, as the last proxy bytes are counted. On Development, one browser's count read at the delete was 20% of its final count. Both browsers measured had their final count 2 minutes after the delete, unchanged at 12 minutes. `usage.final` turns `true` once nothing more is expected: 2 minutes or more after the delete, with its compute closed out and its proxy meter quiet for a minute. A host that could not be reached at the delete reports its last bytes when it is back. `usage` is an estimate; the billing feed holds the charges.

### Read a profile's network use

`GET /v1/browsers/profiles/{id}/usage` answers what the browsers started from the profile sent: `browsers` (this region's, deleted ones included), `egress_bytes`, `residential_bytes` (the profile's managed exit) and an `estimated_cost_usd` with its `breakdown_usd`. Compute is not in it; each browser's `usage` has its own. It counts the hourly meter rows, which are kept 30 days after they are billed, so older bytes drop out of it. Like a browser's `usage`, it is an estimate, and the newest minute or two is not in it yet.

```ts
const used = await client.browsers.profiles.usage(profile.id);
console.log(used.browsers, used.residential_bytes);
```
```python
used = client.browsers.profiles.usage(profile["id"])
print(used["browsers"], used["residential_bytes"])
```
```bash
pt api "/v1/browsers/profiles/$PROFILE_ID/usage"
```
```curl
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/usage" -H "Authorization: Bearer $PT_TOKEN"
```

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
- Every save, upload, and download is recorded in the [audit log](audit.md).
- A `browsers:read` key sees profile metadata only. Reading the state needs `browsers:write`.
- No key can download a [sealed profile](#seal-a-profile).
- Keep downloaded state files out of source control.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The uploaded state is not a valid `storageState`. |
| `forbidden` | 403 | Downloading the state needs `browsers:write`. |
| `profile_sealed` | 403 | The profile is sealed. No key can download its state. |
| `not_found` | 404 | No such profile in your organization. A create with an unknown `profile_id` fails before any browser is made. |
| `browser_not_running` | 409 | `save-profile` needs a `running` browser. |
| `browser_accounts_not_enabled` | 403 | `external_id`, `exclusive`, `include=browser` or a profile's `usage` is not enabled for your organization. |
| `name_taken` | 409 | A profile with that name already exists in your organization. With `external_id` enabled, `profile_id` names it. |
| `external_id_taken` | 409 | Another profile has that `external_id`. `profile_id` names it. |
| `profile_in_use` | 409 | Another browser holds the profile (`exclusive: true`). `browser_id` names it. |
| `profile_sealed` | 409 | A sealed profile cannot be made exportable again. |
| `payload_too_large` | 413 | The state is over 4 MiB. |
| `browser_profile_load_failed` | 502 | The state could not be loaded into the new browser. No browser is left behind. |
| `browser_profile_save_failed` | 502 | The browser's state could not be read. The profile is unchanged. |
