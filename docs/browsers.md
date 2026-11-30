---
icon: Globe
title: Browsers
description: A real Chromium you drive with Playwright, that stays signed in between runs.
---

A browser is a headless Chromium in its own [sandbox](sandboxes.md). Connect with Playwright or any CDP client through a private URL. Use it to give agents and scripts a real browser that keeps its logins.

If every `/v1/browsers` call returns `404 not_found`, Browsers are not enabled for your organization.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";
import { chromium } from "playwright";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({ name: "quickstart", idle_timeout_minutes: 15 });

const pw = await chromium.connectOverCDP(browser.cdp_url);
const page = await (pw.contexts()[0] ?? (await pw.newContext())).newPage();
await page.goto("https://example.com");
console.log(await page.title());
await pw.close();
```
```python
import os
from platinum import Platinum
from playwright.sync_api import sync_playwright

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
browser = client.browsers.create(name="quickstart", idle_timeout_minutes=15)

with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
    page = (pw.contexts[0] if pw.contexts else pw.new_context()).new_page()
    page.goto("https://example.com")
    print(page.title())
    pw.close()
```
```bash
pt browser create --name quickstart --idle-timeout 15   # prints the CDP URL
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "quickstart", "idle_timeout_minutes": 15}'
```

`create` returns once the browser accepts connections, with a `cdp_url`. Reuse the first context to keep the profile's cookies; a new context starts empty.

`pw.close()` only disconnects. The browser bills until it pauses or you delete it.

## Create options

| Field | What it does |
|---|---|
| `name` | Optional label, 1 to 64 characters. |
| `idle_timeout_minutes` | Pause after this many idle minutes. `0`, the default, never pauses. |
| `region` | [Region](regions.md) to run in. |
| `profile_id` | A [saved profile](#saved-profiles) to start from, already signed in. |
| `Idempotency-Key` header | A retry with the same key returns the same browser with a fresh URL. |

`list`, `get` and `delete` work as you'd expect (`pt browser list | get | rm`). Delete removes the browser's disk and profile for good, but never a saved profile.

## Drive a browser from an AI agent

The [MCP server](agents.md#drive-a-browser) has browser tools. An agent can open pages, read them, click, type and take screenshots without any Playwright code, and never sees the CDP URL.

## Pause and resume

```ts
await client.browsers.pause(browser.id);
const resumed = await client.browsers.resume(browser.id); // fresh cdp_url
```
```python
client.browsers.pause(browser["id"])
resumed = client.browsers.resume(browser["id"])  # fresh cdp_url
```
```bash
pt browser pause brw_01...
pt browser resume brw_01...
```

Pausing closes every connection. You can skip `resume`: connecting with a valid CDP URL wakes the browser.

- **The disk survives a pause.** Open tabs and unsaved session cookies may not. To keep a login, [save a profile](#saved-profiles).
- **The idle timer counts new connections and HTTP requests**, not traffic on a connection already open. A script on one long connection still gets paused.

## Get a fresh CDP URL

```ts
const { cdp_url } = await client.browsers.cdpUrl(browser.id, { ttlSeconds: 600 });
const fresh = await client.browsers.cdpUrl(browser.id, { rotate: true });
```
```python
r = client.browsers.cdp_url(browser["id"], ttl_seconds=600)
fresh = client.browsers.cdp_url(browser["id"], rotate=True)
```
```bash
pt browser cdp-url brw_01... --ttl 600
pt browser cdp-url brw_01... --rotate
```

A URL expires after `ttl_seconds`, but connections already open stay open. You can mint one while paused. `rotate` cuts off every earlier URL and needs a `running` browser.

A CDP URL is full control of the browser and its sessions. Treat it like a password. Revoking the [API key](api-keys.md) that minted it does not end it; rotate.

## Saved profiles

A saved profile keeps a login under a name. Sign in once, save, and start later browsers already signed in.

```ts
const profile = await client.browsers.profiles.create("work");
// ... sign in through the browser ...
await client.browsers.saveProfile(browser.id, profile.id);
const signedIn = await client.browsers.create({ profile_id: profile.id });
```
```python
profile = client.browsers.profiles.create("work")
# ... sign in through the browser ...
client.browsers.save_profile(browser["id"], profile["id"])
signed_in = client.browsers.create(profile_id=profile["id"])
```
```bash
pt browser profile create work
pt browser save-profile brw_01... bpf_01...
pt browser create --browser-profile bpf_01...
```

- **What it holds:** cookies, including `httpOnly` and session ones, and each site's `localStorage`, as a Playwright [`storageState`](https://playwright.dev/docs/auth). Not `sessionStorage`, IndexedDB or cache.
- **Saving** needs a `running` browser and replaces what the profile held.
- **Upload and download** a `storageState` file with `profiles.upload` and `profiles.download`. Downloading needs a `browsers:write` key.

A profile can sign in without a password or second factor, so treat it as a credential. Profiles are stored encrypted and every save, upload and download is in the [audit log](audit.md).

## Browser statuses

| Status | Meaning |
|---|---|
| `starting` · `running` | Being created, or ready. |
| `unresponsive` | Chromium is not answering. It restarts on its own within about a minute. |
| `pausing` · `paused` · `resuming` | A paused browser bills only its disk. |
| `failed` | Could not start. `last_error` says why. |

If Chromium crashes or runs out of memory, it restarts without its open tabs. The profile on disk is kept. Reconnect once `get` shows `running`.

## Limits

| | Value |
|---|---|
| Size of a browser | 2 vCPU, 2048 MB, 10 GB disk |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Idle timeout | 0 (never) to 43200 minutes |
| Saved profile | 4 MiB |

A browser bills as a sandbox of its size. See [Billing](billing.md).

## Errors

| Code | Status | Meaning |
|---|---|---|
| `browser_not_running` | 409 | Pause, rotate and save need a `running` browser. |
| `browser_not_paused` | 409 | `resume` needs a `paused` browser. |
| `name_taken` | 409 | A profile with that name exists. |
| `browser_init_failed` | 502 | The browser did not start. Nothing is left behind; create again. |
| `browser_not_ready` | 503 | Chromium is not answering yet. Retry after `Retry-After`. |

Quota and credit errors match [sandboxes](sandboxes.md#errors).

## See also

- **[AI agents](agents.md#drive-a-browser)**: browser tools for MCP clients
- **[API reference](/docs/api)**: every field and response
