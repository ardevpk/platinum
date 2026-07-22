# Security & Multi-Tenancy — VERIFIED (prod-readiness)

Domain: security-tenancy. Every claim below was re-traced against source (`apps/api/src/*`,
`infra/*`, `hosts/host-agent/*`). The prior review (`04-security-tenancy.md`) was treated as a
hypothesis list. Where it over- or under-claimed, that is called out. Two of its findings are
**REFUTED as written and re-scoped**, one hypothesis it raised as a maybe is now **PROVEN**, and
there are **3 NEW findings** — one of which (default-open egress → cloud-metadata SSRF) is a
launch blocker the prior review missed entirely.

---

## 1. VERIFIED FINDINGS TABLE

| id | severity | verdict | file:line | one-line evidence |
|----|----------|---------|-----------|-------------------|
| B1 | **BLOCKER** | PROVEN | `auth.ts:170` | host `pt_live_` key resolves to `role:'admin'` → passes every `role==='admin'` gate + `orgScope` cross-org bypass |
| N1 | **BLOCKER** | NEEDS-REPRO | `infra/03-network.sh:55` | default egress is ACCEPT-ALL; no `169.254.169.254` block → guest SSRF steals host cloud-IAM creds |
| C1 | **CRITICAL** | PROVEN | `server.ts:743-751` | no pre-auth/global rate limit or concurrency cap; every request = ≥1 Postgres auth lookup → CP-wide DoS |
| C2 | **CRITICAL** | PROVEN | `hosts.ts:281,357-390` | `/register` takes attacker-chosen `id` + `onConflictDoUpdate`s a live host's `public_ip` → preview-traffic MITM |
| M1 | **MAJOR** | PROVEN | `server.ts:582-583` | `host.env` ships shared fleet `PT_S3_ACCESS_KEY`/`PT_S3_SECRET_KEY` → one host compromise = whole CAS bucket |
| N3 | **MAJOR** | NEEDS-REPRO | `api/auth.ts:242-245` + `auth.ts:49-50` | any user can create an org named `admin`; `getAdminOrgId()` binds by `name='admin'` with no ORDER BY |
| M3 | MINOR | PROVEN (re-scoped) | `compat/core/dispatch.ts:38-69` | compat re-composes guards today; structural drift risk only. NOT a tenancy hole now |
| N2 | MINOR | PROVEN | `compat/core/auth.ts:37` | compat `authenticate()` accepts `htok_`/ADMIN_TOKEN as "API keys" — extra B1 surface |
| M2 | MINOR | PROVEN (downgraded) | `crypto.ts:3-6` | API-key hashes are unsalted SHA-256; low real risk given 256-bit token entropy |
| R1 | — | **REFUTED** | `api/auth.ts:659-664` | self-service `host:*` scope escalation is CLOSED (canonical-scope gate, bare-super-admin only) |
| R2 | — | **REFUTED** | `sandboxProxy.ts:163,475` | preview URLs use 80-bit ulid tail (not guessable) + client `x-pt-route` stripped (no forge) |

---

## 2. PER-FINDING EVIDENCE + FIX

### B1 — Host API key is `role:'admin'` → full control-plane super-admin (BLOCKER, PROVEN)

**Trace.** `/internal/hosts/register` (`hosts.ts:417-424`) mints each host a `pt_live_` key with
`scopes:['host:*']`, `name:host:<id>`. In `authenticate()`:

```
auth.ts:160  const scopes = (key.scopes ?? []) as string[];
auth.ts:161  const isHostKey = scopes.includes('host:*') || scopes.includes('host');
auth.ts:170  role: isHostKey ? 'admin' : 'org',
auth.ts:175  scopes: isHostKey ? undefined : (...),   // host key is UNSCOPED
```

The resulting ctx is `{ role:'admin', scopes:undefined, sessionId:undefined, hostId:<id> }`. Every
privileged gate keys on `role==='admin'` alone, which this satisfies:

- `/internal/*` gate: `server.ts:853-857` → `auth.role !== 'admin'` is the only check. Host key passes.
  Confirmed by design — `server.ts:1164` comment: *"Behind the /internal/* admin gate; host keys
  (scope host:*) qualify."*
- `requireAdmin` (`cluster.ts:37-42`) is `auth.role !== 'admin'` only → host key can hit
  `POST /v1/admin/hosts/bootstrap-tokens` (`cluster.ts:342`, mint unlimited tokens → register rogue
  hosts → self-sustaining), `DELETE /v1/admin/hosts/:id`, `/drain`, `/roll`, `PATCH /pricing`
  (`cluster.ts:135-313`), `/spend` (fleet billing).
- `orgScope()` (`_helpers.ts:37`): `(auth.role==='admin' && !auth.sessionId) ? true : eq(orgId)`.
  Host key has `role:'admin'`, `sessionId:undefined` → **cross-org `true`**. Verified downstream in
  `loadSbxCached` (`sandboxes.ts:512,521`) whose cache key + query both take the `'*'` bucket → a host
  key reads **any org's** sandbox row incl. `internal_ip` → `execInvm`/exec into other tenants' VMs.
  Same bypass in `volumes.ts:41`, `templates.ts` (`lookupTemplate` crossOrg `sandboxes.ts:448-462`),
  `webhooks.ts`.
- `/metrics` (`server.ts:1070-1072`): `who?.role !== 'admin'` → host key reads fleet + billing intel.
- `/internal/admin/*` (`admin.ts`, `providersRoute` — decrypted cloud-provider creds) → only extra
  defense is `PT_ADMIN_IP_ALLOWLIST`, and `server.ts:871` logs it is **off by default**.

**Failure scenario.** One microVM guest→host escape (the exact event this product exists to
contain), or a leak of `/var/lib/platinum/host-api-key`, yields a credential **operationally
identical to ADMIN_TOKEN**: mint bootstrap tokens, drain/destroy the fleet, read+exec into every
tenant's sandboxes, read decrypted provider creds. Company-ending. The prior `10-security-auth.md`
framed this as "key never rotates" — rotation is irrelevant; the defect is granting a per-host
credential **global admin role at all**.

**Fix (exact).** Introduce a distinct `'host'` role — do NOT let host keys hold `'admin'`.
1. `auth.ts:90-96` — widen `AuthCtx.role` to `'admin' | 'host' | 'org'`.
2. `auth.ts:170` — `role: isHostKey ? 'host' : 'org'`.
3. `server.ts:853-857` — `/internal/*` gate becomes
   `if (auth?.role !== 'admin' && auth?.role !== 'host') return 403;`.
4. Add a route-family guard: a `'host'` role may reach ONLY `/internal/hosts/*` and `/internal/gc/*`
   (host-agent surfaces). Reject `'host'` on `/internal/admin/*` (already IP-gated; add explicit
   `role==='admin'`) — put `if (auth.role==='host') return 403` at the top of `adminRoute` +
   `providersRoute`, and in `clusterRoute.requireAdmin` (`cluster.ts:39`) require `role==='admin'`.
5. `_helpers.ts:37` `orgScope` — change the cross-org predicate to
   `(auth.role==='admin' && !auth.sessionId)` **and** `!auth.hostId` (belt-and-suspenders; after (2)
   a host key is no longer `'admin'`, but this makes the invariant explicit and protects the
   `lookupTemplate`/`loadSbxCached` copies too — audit those three `role==='admin' && !sessionId`
   sites: `sandboxes.ts:448,512`, `_helpers.ts:37`).
6. `/metrics` (`server.ts:1072`) — keep `role !== 'admin'`; a host key (now `'host'`) correctly loses
   metrics access.
7. `authenticate()` still sets `hostId` so `hostSelfGuard` (`hosts.ts:268`) keeps pinning host-self routes.

**Effort:** M (~1 day incl. tests). **Risk of fix:** medium — a missed `role==='admin'` site that a
host-agent legitimately needs would break heartbeats. Grep every `role === 'admin'` /
`role !== 'admin'` (18 sites found under `api/`) and classify each as admin-only vs host-allowed
before shipping. `/internal/gc/chunk-manifests` + `/internal/gc/cas-sweep` (`server.ts:1166,1190`)
MUST allow `'host'`.
**Verify:** integration test — mint a host key via `/register`, assert it 403s on
`POST /v1/admin/hosts/bootstrap-tokens`, `GET /metrics`, `GET /v1/sandboxes/<other-org-sbx>`, and
`GET /internal/admin/*`; assert it still 200s on `/internal/hosts/<self>/heartbeat` and
`/internal/gc/*`. Add `auth.hostscope.test.ts` cases (that file already exists).
**Sequence:** FIRST — everything else (C2, N2) partially chains through it.

---

### N1 — Default egress is ACCEPT-ALL; no cloud-metadata block → guest steals host IAM creds (BLOCKER, NEEDS-REPRO) — NEW

**Trace.** Base forward chain, applied once at host bootstrap (`infra/03-network.sh:52-60`):

```
nft add rule inet platinum_filter forward ct state {established,related} accept
nft add rule inet platinum_filter forward iifname $BRIDGE oifname $EXT_IF accept   # sandbox → world: ALLOW ALL
nft add rule inet platinum_filter forward iifname $EXT_IF oifname $BRIDGE ct state {established,related} accept
nft add rule inet platinum_filter forward iifname $BRIDGE oifname $BRIDGE drop      # only blocks sandbox↔sandbox same-host
```

Sandbox source traffic is masqueraded out (`03-network.sh:47`). A per-sandbox egress policy
(`sandboxes.ts:2803`, `egress.go:34`) is **opt-in** — with no policy set, the sandbox chain doesn't
exist and the ACCEPT-ALL rule governs. There is **no baseline drop for `169.254.0.0/16`** anywhere in
`03-network.sh`, `egress.go`, or `network.go` (grep for `169.254` returns zero hits in the host
network path). The only always-on drop is the sandbox `/16` cross-talk rule and the per-sandbox
first-rule neighbor drop (`egress.go:56`).

**Failure scenario.** Untrusted AI-generated code in any sandbox with no egress policy runs
`curl http://169.254.169.254/latest/meta-data/iam/security-credentials/<role>` (AWS) or
`http://169.254.42.42/` (Scaleway). If the host is a cloud instance with an instance profile, it
receives the host's IAM role credentials → S3/EC2/whatever that role grants. This is the classic
"Capital One" SSRF, on by default, for the workload we most distrust. It also means a guest can reach
any other host's `:80` edge and the CP's public API over `$EXT_IF` (only same-host sandbox↔sandbox is
dropped), widening blast radius.

**Why NEEDS-REPRO (not PROVEN):** reachability of `169.254.169.254` from the guest depends on the
host's routing table (link-local may or may not traverse the `forward` chain as
`oifname=$EXT_IF`) and on whether the deployment cloud exposes a credential-bearing metadata service.
On on-prem/bare-metal with no metadata service the credential-theft leg is inert (but the
open-egress-to-other-hosts leg is not).

**Repro.** On a cloud host, spawn a sandbox with no egress policy; from inside run
`curl -s -m3 http://169.254.169.254/latest/meta-data/iam/security-credentials/` and
`curl -s -m3 http://169.254.42.42/conf`. Any 200 with credential material = PROVEN BLOCKER.

**Fix (exact).** Add an always-on drop for link-local + (optionally) RFC1918 to the base forward
chain, BEFORE the sandbox→world accept, in `infra/03-network.sh` and the equivalent in the
host-agent's chain builder (`egress.go` / `network.go`):

```
nft insert rule inet platinum_filter forward iifname $BRIDGE ip daddr 169.254.0.0/16 drop
# (recommended) also block the CP + peer-host management plane from guests:
nft insert rule inet platinum_filter forward iifname $BRIDGE ip daddr <CP_INTERNAL_CIDR> drop
```

Keep it as a base rule so it applies regardless of per-sandbox policy. If a template legitimately
needs metadata, make that an explicit allow, never the default.
**Effort:** S (one nft rule + host-agent mirror) — but must roll to every host.
**Risk of fix:** low; verify no in-VM agent depends on metadata.
**Verify:** re-run the repro — expect connection refused/timeout. Add to `infra/02-verify.sh`.
**Sequence:** independent of B1; ship ASAP — this is exploitable by any customer today with zero
privileges.

---

### C1 — No pre-auth / global rate limit → unauthenticated DoS of the whole CP (CRITICAL, PROVEN)

**Trace.** Entry middleware order in `server.ts`: (1) shutdown gate `71-83` — increments `inFlight`
but **never rejects on a threshold** (drain-only), (2) `ensureErrorCode` `91`, (3) error envelope.
Then `authMiddleware` (`743-751`) runs `authenticateRequest` unconditionally. `authenticate()`:

- `pt_live_` → indexed `api_keys` SELECT (`auth.ts:135`) + a `bauth_member` SELECT (`149`).
- session cookie → `authBetterAuth` → `auth.api.getSession()` (`auth.ts:282`) **plus** an authoritative
  `bauth_session` PK read (`295-298`) + `bauth_member` read (`306`).

Every `rateAllow()` call site is endpoint-local and post-auth (`contact`, `spawn:${ip}`
`sandboxes.ts`, per-sbx exec/snapshot). Grep confirms **no `rateAllow` before `authMiddleware`** and
**no concurrency cap**. `rateLimit.ts:18` buckets are in-memory (reset on restart, `rateLimit.ts:6-8`).

**Failure scenario.** An unauthenticated client sends `Authorization: Bearer pt_live_x_y` or a bogus
`Cookie: pt.session_token=…` at high RPS. Each request forces ≥1 (session path: ≥3) Postgres
round-trips against the single localhost pool. The pool saturates → legitimate `/v1/*`,
host `/internal/hosts/:id/heartbeat`, and the scheduler all block → hosts miss heartbeats, get marked
`lost` (`hosts.ts:507`), placement fails → **CP + fleet outage from an unauthenticated origin**. A CP
crash-loop under load also wipes the in-memory endpoint limits.

**Fix (exact).** Add a pre-auth token bucket as the FIRST real middleware (after the shutdown gate,
before `authMiddleware`), keyed on `clientIpFromHeaders(c.req.raw.headers)` (`rateLimit.ts:78`), that
429s **before any DB work**; e.g. 50 rps / 100 burst per IP for `/v1/*` + `/internal/*` (exempt
`/internal/hosts/*/heartbeat`? No — keep it, hosts are few and fast; instead allowlist known host IPs
or give host paths a higher bucket). Add a global in-flight **auth-resolution semaphore** (cap
concurrent `authenticateRequest` calls, e.g. 200) so a burst can't queue unbounded DB work. Add a
per-org post-auth bucket for spend-increasing verbs (spawn is currently `spawn:${ip}`,
`sandboxes.ts` — not per-org, so it neither bounds a single org across IPs nor stops a multi-IP
attacker).
**Effort:** S–M. **Risk:** medium — too-low a global limit throttles legit SDK bursts; make it
env-tunable (`PT_PREAUTH_RPS`/`_BURST`) and log-only for one deploy before enforcing.
**Verify:** load-test unauthenticated `Bearer pt_live_bogus` flood; assert 429s appear before
`pg_stat_activity` climbs and that `/health` + host heartbeats stay green.
**Multi-CP caveat:** buckets are per-CP (`rateLimit.ts:9-11`) → effective limit is N×. Before HA,
move to a shared store (Redis) or the global limit is fiction. Document now.

---

### C2 — `/register` accepts attacker-chosen host `id` and overwrites a live host's `public_ip` (CRITICAL, PROVEN)

**Trace.** `hosts.ts:281` `const id = body.id ?? host_ulid()` — fully caller-controlled. Normal
register upserts with `onConflictDoUpdate` (`hosts.ts:357-390`) setting `publicIp`, `internalIp`, and
a `state` CASE (`367`) that flips only `installing→verifying` and otherwise **preserves** state — so a
live `ready` host keeps serving while its `public_ip` is silently repointed.
`sandboxProxy.lookupRoute` selects `h.public_ip` (`sandboxProxy.ts:165`) and `Bun.connect`s to it
(`651`); `buildRouteHint` (`221-231`) signs+forwards `internalIp`+`exposures`. Overwriting a victim
host's `public_ip` redirects **all preview/app traffic for every sandbox on that host** to the
attacker IP and hands over the CP-signed route hint.

**Reachability.** `/register` is under `/internal/*` (mounted `server.ts:1195`), which requires
`role==='admin'`. So the caller needs: a host key (role admin — **B1**, and `bs` is null so it takes
the plain upsert branch and repoints publicIp), OR an unused `htok_` bootstrap token (role admin,
`auth.ts:124`), OR ADMIN_TOKEN. The bootstrap-token vector survives even after B1 is fixed — a
lower-trust, single-purpose credential must not be able to overwrite an existing host.

**Fix (exact).** In `/register` (`hosts.ts:279`): on a bootstrap-authed (`bs != null`) or host-key
register, reject `body.id` that already exists **unless** the caller is that host's own key
(`auth.hostId === body.id`, mirroring `hostSelfGuard`). Bind the bootstrap token to the host it was
minted for — `bootstrap-tokens` mint already takes `region` (`cluster.ts:344-347`); add
`expected_host_id` and enforce at register. Never let a bootstrap/host register mutate an existing
row's `public_ip`/`internal_ip` (only the row's own host key may). The `/vsock-cert` route already
does exactly this IP-binding (`hosts.ts:459-469`) — reuse the pattern.
**Effort:** S. **Risk:** low — first-time registration (no existing row) is unaffected; re-register
after host-agent restart uses the host's own key so it still updates.
**Verify:** with a fresh bootstrap token, `POST /register {id:<prod-host-id>, publicIp:<attacker>}`
→ expect 403; with the host's own key → 200 update.
**Sequence:** after B1 (removes the host-key vector); the bootstrap-token vector fix is independent.

---

### M1 — `host.env` ships shared fleet S3 credentials (MAJOR, PROVEN)

**Trace.** `install.sh` (rendered `server.ts:562-587`) writes `/etc/platinum/host.env` (mode `0600`
root) containing `PT_S3_ACCESS_KEY` + `PT_S3_SECRET_KEY` (`server.ts:582-583`) — the fleet's shared
CAS/template bucket creds — propagated verbatim from the CP env. One host compromise (the assumed
threat) yields read (and, depending on the bucket policy, write/delete) over **every template and
snapshot in the fleet**. Combined with the host key (B1), a compromised host is a fleet-wide secret
depot.

**Correction to prior review:** the same file also writes `ADMIN_TOKEN=$TOKEN`, but `$TOKEN` is the
`htok_` **bootstrap** token (`cluster.ts:372` builds `install_command` with the `htok_` secret), which
is single-use and **already consumed** by the time the host is running (`hosts.ts:399-406`). So that
line is a *dead* credential, not "the bootstrap secret still live" — the real, live leak is the S3
key pair. Downgrade the ADMIN_TOKEN concern; keep the S3 concern.

**Fix.** Scope S3 creds per-host: issue prefix-restricted IAM / bucket-policy creds bound to the
host's `PT_S3_PREFIX` (`server.ts:584`) instead of the shared root key, or front CAS with a
CP-issued short-lived STS token per host. Delete the vestigial `ADMIN_TOKEN=$TOKEN` line from the
rendered `host.env` once the per-host key is minted (host-agent should also `unlink` it post-boot).
**Effort:** M (IAM/bucket-policy work + rollout). **Risk:** medium — a mis-scoped prefix policy breaks
cross-host template fetch (the exact bug the comment at `server.ts:572-578` warns about); stage on one
host first. **Verify:** from a host, assert its S3 creds can read `PT_S3_PREFIX/<self>` but 403 on
another host's prefix + on bucket-wide list/delete.

---

### N3 — Any user can create an org named `admin`; `getAdminOrgId()` binds by unqualified `name='admin'` (MAJOR, NEEDS-REPRO) — NEW

**Trace.** `POST /v1/auth/orgs` (`api/auth.ts:242-245`) accepts any `name` (2–80 chars) with **no
reserved-name check** and inserts it. `getAdminOrgId()` (`auth.ts:46-62`) does
`SELECT id ... WHERE name='admin' LIMIT 1` with **no ORDER BY** — and the header comment (`auth.ts:42-44`)
claims it picks `metadata.system='admin'`, which the code **does not do** (comment lies about the
implementation). The admin org is the `orgId` stamped on ADMIN_TOKEN (`auth.ts:127`), host keys
(`hosts.ts:419`), bootstrap tokens (`auth.ts:124`), and admin-token audit rows (`auth.ts:234-246`).

**Failure scenario.** A tenant creates an org literally named `admin`. Now two rows match `name='admin'`;
`LIMIT 1` with no `ORDER BY` returns an arbitrary one, decided by Postgres physical order / plan and
re-evaluated on the next cold CP process (result cached per-process at `auth.ts:47`). If it binds to
the tenant's org: admin-token / host audit + billing rows land in the tenant's org (tenant reads them
via the org-facing `/v1/audit` → cross-tenant ops-activity leak), and any code path that trusts
`orgId===adminOrgId` is now tenant-controlled. Low probability (requires the tenant row to win the
tie on a given boot) but high blast radius and trivially attacker-triggerable.

**Fix.** (1) Reserve `admin` (and `system`) as org names/slugs in `POST /orgs` (`api/auth.ts:242`) —
400 on match, case-insensitive. (2) Make `getAdminOrgId()` select by `metadata.system='admin'` (as
the comment already claims) and stamp that on the real admin org at creation (`auth.ts:57`); add
`ORDER BY created_at ASC LIMIT 1` as a deterministic tiebreak. **Effort:** S. **Risk:** low.
**Verify:** create an org named `admin` → 400; unit-test `getAdminOrgId` returns the `metadata.system`
row even when a decoy `name='admin'` org exists.

---

### M3 — Compat control planes sit outside `/v1/*`; safe today, fragile by construction (MINOR, PROVEN, re-scoped down)

`/api/e2b/*`, `/api/daytona/*`, and the bare `/sandbox`,`/toolbox` aliases (`server.ts:913-933`) do
NOT traverse the `/v1/*` stack. **Credit, verified:** mutating paths dispatch through
`compat/core/dispatch.ts`, which re-composes the scope gate (`38-48`), spend gate (`53-65`), and
audit safety net (`69`) — so scoped/read-only keys and 402-over-limit are honored and tenancy is not
widened today. Risk is purely structural: a future compat route that touches the DB directly instead
of via `internalRequest` bypasses all four guards. Prior review rated MAJOR; downgrade to MINOR
(no live hole). **Fix:** add a mount-level test asserting every `/api/{e2b,daytona}` mutation routes
through the dispatcher; fold the `/v1` + compat guard copies into one shared factory so they can't
drift.

---

### N2 — Compat auth accepts `htok_`/ADMIN_TOKEN as "API keys" (MINOR, PROVEN) — NEW

`authenticateCompat` (`compat/core/auth.ts:37`) hands the raw header straight to `authenticate()`,
which accepts `htok_` bootstrap tokens (`auth.ts:120`), ADMIN_TOKEN (`auth.ts:126`), and host keys —
not just user `pt_live_` keys. So an `X-API-KEY: htok_…` or ADMIN_TOKEN on the e2b/daytona surface
authenticates as `role:'admin'` and (admin bypasses scope+spend in the dispatcher,
`dispatch.ts:40,57`) gets cross-org sandbox control. This is a widened B1 surface. **Fix:** in
`authenticateCompat`, reject tokens that aren't `pt_live_`-shaped (or explicitly reject
`role==='admin'`/`hostId`/bootstrap ctxs) before returning. **Effort:** S. Sequence: fold into B1.

---

### M2 — Unsalted SHA-256 API-key hashes (MINOR, PROVEN, downgraded)

`crypto.sha256Hex(token)` (`crypto.ts:3-6`), stored in `api_keys.hash` with a unique `prefix`; no
salt column. Tokens are 256-bit random (`b32(32)`, `crypto.getRandomValues`), so rainbow tables are
infeasible and this is genuinely **low**. A DB exfil makes stolen hashes non-reversible; the only
marginal gain from salting is defense against a future weak-token bug. Backlog, not a blocker. (Prior
`10-security-auth.md` rated HIGH — overstated given the entropy.)

---

### R1 — REFUTED: self-service `host:*` scope escalation

The prior threat model worried a user could mint a key with `scopes:['host:*']` and self-escalate to
admin. **Closed:** `POST /v1/auth/api-keys` (`api/auth.ts:642-664`) normalizes scopes FIRST
(`normalizeScopes` lowercases+trims, `scopes.ts:47`) then gates on the **canonical** result, and
refuses `PRIVILEGED_SCOPES={'host','host:*'}` unless the caller is the bare super-admin
(`role==='admin' && !sessionId && !apiKeyId`, `auth.ts:661`). Case/whitespace bypass (`"HOST:*"`,
`" host:*"`) is defeated because the gate runs on the normalized form. The `name:'host:<id>'` →
`hostId` derivation only fires when `isHostKey` (scopes include host:*), so a user can't fabricate a
host binding via `name` either. Verified robust.

---

### R2 — REFUTED: preview-URL guessability / route-hint forgery

Preview URLs carry the full `sbx_<ulid>` tail — the lookup is `WHERE lower(s.id)=lower('sbx_'+shortId)`
(`sandboxProxy.ts:163-171`), ~80 bits of ulid randomness → not enumerable. Client-supplied
`x-pt-route`/`x-pt-route-sig` are stripped before forwarding (`sandboxProxy.ts:475`) and the CP
overwrites them with its own HMAC-signed hint (`491-492`), so a client cannot forge a route to another
sandbox/internal port. The public-preview no-auth design is intentional and correctly bounded. (Noted
residual, unchanged from prior: if `EDGE_HINT_SECRET` is unset, `buildRouteHint` returns null and the
edge falls back to its own DB lookup — fails safe, no forgery — but add a prod warn since the perf path
silently degrades.)

---

## 3. NEW FINDINGS (summary)

- **N1 (BLOCKER, NEEDS-REPRO):** default egress ACCEPT-ALL, no `169.254.0.0/16` block → guest SSRF to
  cloud metadata → host IAM credential theft. `infra/03-network.sh:55`. Missed by prior review.
- **N3 (MAJOR, NEEDS-REPRO):** unreserved org name `admin` + unqualified `getAdminOrgId()` lookup →
  admin-org can bind to a tenant org (audit/billing cross-tenant leak). `api/auth.ts:242` + `auth.ts:49`.
- **N2 (MINOR, PROVEN):** compat `authenticate()` accepts bootstrap/ADMIN tokens as API keys — extra B1
  surface. `compat/core/auth.ts:37`.
- Also noted (observations, not scored): the base forward chain only drops **same-host**
  sandbox↔sandbox (`03-network.sh:59`); a guest can reach **other hosts' `:80` edge and the CP's public
  API** over `$EXT_IF`. Fold the peer-host/CP CIDR drop into the N1 fix.

---

## 4. DOMAIN SCALE CEILING

Where security-tenancy breaks as sandbox count grows:

1. **Auth is a synchronous DB hit with no positive cache.** Every request does ≥1 (`pt_live_`) or ≥3
   (session) Postgres reads (`auth.ts:135,149,295,306`). The CP's Postgres is a single localhost
   instance with a bounded pool. The wall is **request RPS, not sandbox count** — at low-thousands RPS
   the pool saturates (this is C1's mechanism). Millions of sandboxes → millions of concurrent SDK
   clients polling → this ceiling is hit long before any per-sandbox limit. Needs an in-memory
   short-TTL auth cache keyed on token hash + a shared rate store.

2. **In-memory rate/route/last-touch maps are per-CP and capped.** `rateLimit.ts` buckets,
   `sbxCache`/`tplCache` (10k cap, `sandboxes.ts:525`), `routeCache`, `lastTouched`,
   `adminTokenAuditTouch` (256 cap). Single-CP they're fine to ~10k active entities; at millions of
   preview IPs the 10-min-idle eviction churns and the caps thrash. Multi-CP HA makes every rate limit
   N× (documented `rateLimit.ts:9-11`) — the global pre-auth limit C1 proposes is **fiction under HA**
   until moved to Redis. This is the hard ceiling for horizontal CP scaling.

3. **The admin/host trust model is coarse and blast-radius-unbounded.** Until B1's role split lands,
   the fleet has exactly two trust tiers (admin vs org) and every host holds tier-1. At N hosts the
   probability that *some* host is compromised → 1, and any single compromise = whole-fleet + all-tenant.
   The domain does not safely scale past a handful of hosts running untrusted code until B1 + N1 close.

4. **`getAdminOrgId` singleton + orgScope `true` bypass** assume "one admin org, few admin
   credentials." As tenant count grows the N3 name-collision surface and the number of admin-role
   credentials (one per host) both grow linearly — the cross-org `true` predicate (`_helpers.ts:37`) is
   evaluated on the hot read path for every admin/host request, so a mis-scoped credential leaks at
   fleet scale, not just in a corner case.
