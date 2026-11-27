---
icon: LayoutDashboard
title: Console
description: Serve the web console, create the first account, and get an API key.
---

The console is the web dashboard for sandboxes, templates, volumes, API keys and organizations. It runs next to the control plane, on its own hostname.

## Turn it on

Point a DNS name such as `app.example.com` at the control plane, then pass it to `setup.sh`.

```bash
# on the control plane, in platinum/infra/compose
./setup.sh --console-domain app.example.com
docker compose up -d
```

When the console and API names are siblings, `setup.sh` sets `PT_COOKIE_DOMAIN` to their parent (`.example.com`). The console's terminal needs that shared cookie.

## Create the first account

After a one-command install, sign in at `https://app.example.com/dashboard` with your email and the printed password. Both are also in `infra/compose/admin.env`.

After a `setup.sh` install, sign up there with an address in `PT_ADMIN_EMAILS`. `setup.sh --email` put yours there. A listed address can always sign up, even in `invite-only` mode.

The account becomes a platform admin once its address is verified, through the emailed link or by signing in with Google.

### Without an email provider

With no email provider and no Google sign-in, confirm the address from the control plane. Use the account's password, from `admin.env` or the one you chose at sign-up.

```bash
# on the control plane, in platinum/infra/compose
ADMIN_TOKEN=$(grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
read -rsp 'Console password: ' PW; echo
jq -n --arg email you@example.com --arg password "$PW" '{$email, $password}' |
  curl -fsS -X POST https://api.example.com/internal/admin/admin-emails/confirm \
    -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d @-
unset PW
```

The response is `{"email":"you@example.com","role":"admin"}`. Reload the console and `/admin` opens.

| Answer | Meaning |
|---|---|
| `password_mismatch` | Someone else registered the address first. Do not confirm it. |
| `no_account` | Nobody has signed up with the address yet. |

## Sign up without the console

In `invite-only` mode the address must be in `PT_ADMIN_EMAILS`. The `origin` header must be your API URL or the console URL.

```bash
API=https://api.example.com
curl -fsS -X POST $API/api/auth/sign-up/email -H "origin: $API" -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"…","name":"you"}'
```

Then confirm the address as in [Without an email provider](#without-an-email-provider).

## Create an API key

Open **API Keys** in the dashboard and create a key. Then point the SDK or CLI at your API:

```bash
export PT_API_URL=https://api.example.com
export PT_TOKEN=pt_live_…
```

From a terminal, sign in for a session token and post to `/v1/auth/api-keys`. The key is in `token`, shown once.

```bash
SESSION=$(curl -si -X POST https://api.example.com/api/auth/sign-in/email \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"…"}' | tr -d '\r' | awk -F': ' 'tolower($1)=="set-auth-token"{print $2}')
curl -s -X POST https://api.example.com/v1/auth/api-keys \
  -H "Authorization: Bearer $SESSION" -H 'content-type: application/json' \
  -d '{"name":"cli"}'
```

Every guide in these docs works against your install. Start with the [Quickstart](../quickstart.md).

## Invite people

Anyone not in `PT_ADMIN_EMAILS` needs a pending invite for their exact address, sent from the console. Invites are emailed, so they need an email provider.

| `PT_SIGNUP_MODE` | Who can sign up |
|---|---|
| `invite-only` (from `setup.sh`) | `PT_ADMIN_EMAILS` and invited addresses |
| `closed` | `PT_ADMIN_EMAILS` and invited addresses |
| `open` | Anyone, limited by `PT_SIGNUP_DOMAIN_ALLOWLIST` when set |

Google and GitHub sign-in appear when `GOOGLE_CLIENT_*` or `GITHUB_CLIENT_*` is set.

## Know the routes

| Path | Page |
|---|---|
| `/dashboard` | The dashboard: sign in, sign up, every tab |
| `/admin` | The operator panel, for platform admins |
| `/cli-auth` | The browser step of `pt login` |

For sign-in, cookie and email problems, see [Troubleshooting](troubleshooting.md#fix-sign-in-and-email).
