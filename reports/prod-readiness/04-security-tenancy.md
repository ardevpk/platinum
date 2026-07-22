# 04 — Security & Multi-Tenant Isolation (prod-readiness review)

Reviewer stance: skeptical principal infra engineer, launch-blocking bar (Fly/E2B/AWS-GA
level). Platinum runs **untrusted AI-generated code** in Cloud-Hypervisor microVMs and will
host Kortix's own production agents. The defining threat is **guest → host → control-plane
escalation** and **cross-tenant reach**. Everything below was traced against source
(`apps/api/src/*`), not against the existing `reports/10-security-auth.md`, which is used only
as a map of intent. Deltas from that report are called out.

Verdict up front: the **per-request tenancy model is genuinely well built** (see "Credit"
section) — `orgScope()` is applied consistently, cache keys mirror the scope predicate, the
compat layer re-composes its guards, bootstrap-token consume is atomic, ADMIN_TOKEN/EDGE_HMAC
refuse dev-defaults in prod. But there is **one architectural BLOCKER** (host key == full CP
super-admin) that, on a platform whose whole reason to exist is running hostile code on
bare metal, is a bet-the-company issue, plus a **CP-wide DoS** with no backpressure and a
**host-record hijack** primitive. Do not GA until BLOCKER + the two CRITICALs are closed.

---

## BLOCKER

### B1 — A host API key is `role: 'admin'` → full control-plane super-admin. Guest→host escape = fleet takeover + all-tenant data access. (PROVEN)

**Where:** `apps/api/src/auth.ts:160-176` (host key → `role: isHostKey ? 'admin'`),
`apps/api/src/api/cluster.ts:37-41` (`requireAdmin` checks only `auth.role !== 'admin'`),
`apps/api/src/api/_helpers.ts:36-45` (`orgScope` treats `role==='admin' && !sessionId` as the
cross-org `true` bypass), `apps/api/src/server.ts:848-857` (`/internal/*` gate = role admin).

**Trace.** At `/register` (`hosts.ts:407-424`) every sandbox host is minted a `pt_live_…` key
with `scopes: ['host:*']`, `name: host:<id>`. In `authenticate()` that key resolves to
`role: 'admin'`, `scopes: undefined`, `apiKeyId` set, **no `sessionId`**. There is exactly one
route-family guard that distinguishes a host key from a real operator — `hostSelfGuard()`
(`hosts.ts:268-275`), which pins `auth.hostId` and only wraps the host-self routes
(`/state`, `/heartbeat`, `/commands/*`, `/snap-refs`, `/replica-arrived`, `/vsock-cert`).
**Every other admin-gated surface keys on `role==='admin'` alone**, which a host key satisfies:

- `POST /v1/admin/hosts/bootstrap-tokens` (`cluster.ts:342`, guard = `requireAdmin`) → mint
  unlimited bootstrap tokens → register rogue hosts (each mints its own host key) → self-sustaining.
- `DELETE /v1/admin/hosts/:id`, `POST …/drain`, `…/roll`, `PATCH …/pricing` (`cluster.ts:135-313`) →
  drain/destroy the live fleet.
- `orgScope()` bypass: `loadSbxCached` (`sandboxes.ts:512`), volumes (`volumes.ts:130-223`),
  templates (`templates.ts:395`) all fall into the `role==='admin' && !sessionId` cross-org
  bucket → a host key can **read and mutate every org's sandboxes, volumes, and templates**,
  including each row's `internal_ip` (→ `execInvm` command execution into other tenants' VMs).
- `GET /metrics` (`server.ts:1071`) → fleet + billing intel.
- `/internal/admin/*` (`admin.ts`) → all admin panel data; only defended further if
  `PT_ADMIN_IP_ALLOWLIST` is set (`server.ts:867-872` logs that it is *not* set by default).

**Failure scenario.** A single microVM guest escapes to its host (the exact thing this
product must assume is *attempted* daily), or `/var/lib/platinum/host-api-key` leaks, or one
host is physically/remotely compromised. The attacker now holds a credential that is
**operationally identical to `ADMIN_TOKEN`**. Blast radius: **entire fleet + every tenant's
data + code execution into any sandbox**. This is company-ending.

`reports/10-security-auth.md` rates this **CRITICAL** (threat #3) but frames it as "never
rotates." Rotation is secondary — the real defect is that a per-host credential is granted
*global admin role* at all. Rotation on a 90-day timer does nothing for a key stolen on day 1.

**Fix.** Give host keys their own role. Add `role: 'host'` to `AuthCtx`; in `auth.ts` set host
keys to `role:'host'` (not `'admin'`). Change the `/internal/*` gate to
`auth.role === 'admin' || auth.role === 'host'`, and make `hostSelfGuard` the *only* thing a
`'host'` role can pass under `/internal/hosts/:id/*` — reject `'host'` on `/internal/admin/*`.
In `requireAdmin` (cluster + providers) and in `orgScope`, require `role==='admin'` **and**
that the credential is not a host key (e.g. check `!auth.hostId`). Net: a host key can only
drive its own host-self routes; it can no longer mint tokens, touch other hosts, or read
cross-tenant data. ~40 LoC, one enum value, no schema change.

---

## CRITICAL

### C1 — No global / pre-auth rate limit → one client can DoS the whole control plane via the auth path. (PROVEN)

**Where:** `apps/api/src/server.ts:743-751` (`authMiddleware` — no throttle),
`apps/api/src/auth.ts:135` (pt_live_ prefix → indexed DB SELECT per request),
`apps/api/src/auth.ts:279-303` (`authBetterAuth` → `auth.api.getSession()` → session-table
lookup per request). All `rateAllow()` call sites are endpoint-local:
`contact`, `billing/checkout`, `sandboxes exec` (per-sbx), `spawn` (per-IP), `snapshot`
(per-sbx). **Nothing throttles the request before authentication runs.**

**Trace.** Every `/v1/*` and `/internal/*` request runs `authenticateRequest`. A crafted
`Authorization: Bearer pt_live_x_y` forces an indexed `api_keys` lookup; a crafted
`Cookie: pt.session_token=…` fails the signed cookie-cache and falls through to a
`bauth_session` DB read. Either way an **unauthenticated** attacker converts each HTTP request
into ≥1 Postgres round-trip, with no per-IP ceiling and no concurrency cap. The CP's Postgres
is a single localhost instance with a bounded pool (see report 05).

**Failure scenario.** A modest flood (even a single fast client, trivially a small botnet)
saturates the DB connection pool with auth lookups → legitimate `/v1/*` traffic, host
heartbeats (`/internal/hosts/:id/heartbeat`), and the scheduler all block on the pool → hosts
miss heartbeats and get marked lost, sandboxes fail to place. Blast radius: **whole CP → whole
fleet outage**, from an unauthenticated origin. The in-memory buckets also reset on CP restart
(`rateLimit.ts:6-8`), so a crash-loop under load removes even the endpoint-local limits.

Answering the brief's question directly: **yes, one tenant (or anyone) can DoS the CP.** The
spawn limit is keyed `spawn:${ip}` (`sandboxes.ts:668`), not per-org, so it neither protects
the CP from a multi-IP attacker nor fairly bounds a single org across IPs.

**Fix.** Add a global pre-auth token bucket at the top of the `/v1/*` and `/internal/*` chains
keyed on `clientIpFromHeaders()` (e.g. 50 rps / 100 burst) that 429s *before* any DB work, plus
a hard cap on concurrent in-flight auth resolutions. Add a per-org bucket after auth for spend-
increasing verbs. Document the N×rate multi-CP caveat (already noted in `rateLimit.ts:9-11`) and
move buckets to a shared store before multi-CP HA, or the global limit is fiction under HA.

### C2 — `/register` accepts an attacker-chosen host `id` and `onConflictDoUpdate`s an existing host's `public_ip` → sandbox/app preview traffic hijack. (PROVEN)

**Where:** `apps/api/src/api/hosts.ts:279-391`. `const id = body.id ?? host_ulid()` — fully
caller-controlled. The insert is `.onConflictDoUpdate({ target: hosts.id, set: { publicIp:
body.publicIp, internalIp: body.internalIp, … }})`; the `state` CASE only flips
`installing→verifying` and otherwise **preserves** state, so a live `ready` host keeps serving
while its `public_ip` is silently repointed.

**Trace.** `sandboxProxy.lookupRoute`/`lookupAppRoute` (`sandboxProxy.ts:108-186`) select
`h.public_ip` for the sandbox's host and `Bun.connect` to it (`:499-703`); `buildRouteHint`
also signs and forwards `internalIp`. Overwriting a victim host's `public_ip` in the `hosts`
row therefore redirects **all preview + app traffic for every sandbox on that host** to an
attacker-controlled IP, and hands the attacker the CP-signed route hint (internal IP +
exposures) for free.

**Failure scenario.** Any holder of a valid unused `htok_` bootstrap token (short-lived,
admin-minted — but see B1, which lets a host key mint them at will, and note the token travels
in cleartext as a `curl … | sudo bash -s -- $secret` arg, visible in host process lists / shell
history) POSTs `/register` with `id` = a production host's id and `publicIp` = their box.
Blast radius: **MITM of one host's entire tenant workload**, escalating to fleet-wide when
chained with B1.

**Fix.** On a bootstrap-token register, reject `body.id` that already exists unless the caller
is that host's own key (mirror `hostSelfGuard`). Bind the bootstrap token to the host id/IP it
was minted for (the mint route already accepts a `region`; add `expected_host_id` / IP CIDR and
enforce SAN-style at register — the `/vsock-cert` route at `hosts.ts:459-470` already does exactly
this IP-binding for certs, so the pattern exists in-repo). Never let a bootstrap-authed register
mutate an existing host's `public_ip`/`internal_ip`.

---

## MAJOR

### M1 — Host bootstrap footprint leaks shared fleet secrets. (PROVEN)

`install.sh` (rendered in `server.ts:566-587`) writes `/etc/platinum/host.env` containing
`ADMIN_TOKEN=$TOKEN` (the bootstrap secret) **and the shared `PT_S3_ACCESS_KEY` /
`PT_S3_SECRET_KEY`** for the fleet's template/CAS bucket. So a single host compromise yields
the shared object-store credentials for *every* template and snapshot in the fleet (read and
likely write/delete). Combined with B1's host key, a compromised host is a fleet-wide secret
depot. File mode is `0600` root (good), but the microVM guests live on this host; the whole
point of the review is that we must assume the boundary is attacked.
**Fix:** scope S3 creds per-host (prefix-restricted IAM / bucket policy on `PT_S3_PREFIX`), and
stop persisting the bootstrap token after the per-host key is minted (the host-agent should
delete `ADMIN_TOKEN` from `host.env` once `host-api-key` is written).

### M2 — API-key hashes are unsalted SHA-256, no per-key salt column. (PROVEN, low real risk)

`crypto.sha256Hex(token)` with `api_keys.hash` and a unique `prefix` (`schema.ts:13-18`); no
`salt` column (report 10 Fix 1 not applied). Because tokens are 256-bit random (`b32(32)`),
rainbow tables are infeasible and this is genuinely **low** — but a DB exfil + a weak/duplicated
token would be directly usable, and salting is cheap insurance. Keep it on the backlog, not a
launch blocker. (I flag it only because report 10 lists it as HIGH in its TL;DR — that rating
is overstated given the token entropy; MAJOR→LOW is the honest call.)

### M3 — Compat control planes are outside `/v1/*`; safe today, fragile by construction. (PROVEN)

`/api/e2b/*` and `/api/daytona/*` (+ the bare `/sandbox`, `/toolbox` aliases,
`server.ts:913-933`) do **not** pass through the `/v1/*` middleware stack. Credit: the mutating
paths dispatch in-process through `compat/core/dispatch.ts`, which **re-composes** the scope
gate, spend gate, and audit safety-net (`dispatch.ts:38-69`) — verified, so scoped/read-only
keys and 402 over-limit are honored, and this does **not** widen tenancy today. The risk is
structural: any future compat route that calls the DB directly instead of via `internalRequest`
silently bypasses all four guards, and the envd channel uses a *separate* token
(`compat/e2b/accessToken.ts`) whose org-binding correctness is out of this file's reach. **Fix:**
add a mount-level assertion/test that every `/api/{e2b,daytona}` mutation goes through the
dispatcher, and fold the compat dispatcher's guards into a single shared middleware factory so
the `/v1` and compat copies can't drift.

---

## MINOR / observations

- **Preview URL trust is fully delegated to the host edge.** `proxySandboxRequest` does **no**
  auth and **no** org check (correct for public previews) and forwards `exposures` taken from
  user-controlled `sandboxes.metadata.exposures` (`sandboxProxy.ts:182,225`). Public/private +
  `?t=` token gating is enforced *only* at the host edge from the signed hint. That's a
  defensible design, but it means a host-edge bug exposes any private port; the CP has no
  belt-and-suspenders check. URLs use the full `sbx_<ulid>` tail (80 bits random) — not
  guessable. Good. Client-supplied `x-pt-route(-sig)` is stripped (`sandboxProxy.ts:475`) — good.
- **`EDGE_HINT_SECRET` has no prod guard** (unlike `ADMIN_TOKEN`/`EDGE_HMAC_SECRET`). Empty →
  `buildRouteHint` returns null and the edge falls back to its own DB lookup, so it fails safe
  (no forgery), but a half-configured prod loses the perf path silently. Add a prod warn.
- **`/v1/contact` (the newly added public route) is clean.** Per-IP token bucket
  (`0.05 rps / 3 burst`), field length caps, HTML-escaped, email delivered via Mailtrap JSON
  API (not SMTP) so there is **no** CRLF header-injection despite name/email landing in the
  subject. The "public-before-auth" pattern is correctly bounded here. The broader pattern
  (Stripe/git-push/github-callback/contact registered before `authMiddleware`) each carry their
  own verification (Stripe sig, HMAC, signed state) — verified, no auth hole.
- **`getAdminOrgId()` auto-creates an `admin` org on demand** (`auth.ts:51-60`) selecting by
  `name='admin'`. If any tenant is ever allowed to name an org "admin", this lookup could bind
  the admin org to a tenant row. Confirm org names can't be `admin` (or select by
  `metadata.system='admin'` as the comment claims but the code does not do).

---

## Credit — what is genuinely well built (balance, not a hit piece)

- **Per-request tenancy is careful and consistent.** `orgScope()` is applied on every
  sandbox/volume/template read+mutate; session-admins are scoped to their active org (only the
  bare `ADMIN_TOKEN`/host path is cross-org); `loadSbxCached`'s cache key *mirrors* the scope
  predicate (`sandboxes.ts:507-512`) specifically to avoid serving one org's row from another's
  cache bucket — that's a subtle cross-tenant cache-poisoning trap they already closed.
- **Bootstrap-token consume is atomic** (`hosts.ts:399-406`, conditional `UPDATE … WHERE
  used_at IS NULL RETURNING`) — report 10 Fix 2 is implemented; one leaked token can't mint N keys.
- **`hostSelfGuard` is fail-closed** and pins `hostId` so one host can't drive another's queue.
- **`/vsock-cert` binds the trust anchor to the host's registered IPs** and re-serializes exactly
  one validated CA:TRUE cert (`hosts.ts:439-478`) — good supply-chain hygiene on host cert trust.
- **Compat dispatcher re-composes the guards** rather than exposing a second unguarded surface.
- **Fail-closed secrets:** envd/compat tokens refuse the default secret (`accessToken.ts:43-59`);
  `ADMIN_TOKEN` and `EDGE_HMAC_SECRET` throw on dev-default under `PT_PRODUCTION`
  (`auth.ts:37-39`, `hmac.ts:7-9`); AES-256-GCM for stored provider creds with the key held
  outside the DB (`crypto`/`secrets.ts`).
- **ADMIN_TOKEN use is audited** (throttled, per IP+route — `auth.ts:181-248`) — report 10 Fix 3
  implemented; constant-time compares (`ctEq`) on the static token.

---

## Final message — BLOCKER + CRITICAL isolation/auth findings

- **B1 (BLOCKER):** host `pt_live_` key is granted `role:'admin'` → any guest→host escape or host-key leak = full CP super-admin: mint bootstrap tokens, drain/delete the fleet, and read+exec into *every* org's sandboxes/volumes/templates via the `orgScope` admin bypass. `auth.ts:170`, `cluster.ts:37`, `_helpers.ts:36`. Fix: give host keys a distinct `'host'` role usable only on host-self routes.
- **C1 (CRITICAL):** no global/pre-auth rate limit; every request drives a DB auth lookup (`auth.ts:135`, `authBetterAuth` getSession), so an unauthenticated flood exhausts the Postgres pool and takes the whole CP (and fleet) down. Add a pre-auth per-IP bucket that 429s before DB work.
- **C2 (CRITICAL):** `/register` takes an attacker-chosen host `id` and `onConflictDoUpdate`s an existing host's `public_ip`, repointing all of that host's sandbox/app preview traffic to an attacker IP (and leaking the signed route hint). `hosts.ts:279-391`. Reject id-collision on bootstrap register and bind the token to host id/IP.
