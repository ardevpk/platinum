// Org Secrets — the tenant-facing API (design v2 §0, §5).
//
// A secret is an org-scoped encrypted credential that the guest NEVER holds.
// The sandbox gets nothing: no env var, no placeholder, no file. The host's
// egress proxy writes the plaintext into an allowlisted request header, for an
// allowlisted destination host, on its way out. That is the whole product
// (`transform-only`, the only mode v2 ships).
//
// ── Why this router is mounted at TOP-LEVEL /v1/secrets ────────────────────
// NOT under sandboxesRoute. `sandboxesRoute` is mounted by four dispatch
// planes and two of them (the apps rollout loopback and the apps route
// loopback) run NO scope gate at all, so a bind route living under it would be
// reachable with no `secrets:use` check whatsoever. `requiredScope()` in
// scopes.ts already assumes the top-level path and grades
// `/v1/secrets/bindings` as `use` rather than `write`.
//
// ── The five rules this file exists to enforce ─────────────────────────────
//  1. A VALUE IS NEVER RETURNED. Not on create, not to a platform admin, not
//     anywhere. Every response is an explicit projection (publicSecret /
//     publicBinding) — a raw drizzle row is never handed to c.json(), so a
//     column added later cannot leak by default. `Cache-Control: no-store` on
//     every response, including errors.
//  2. EDITING allow[]/headers[]/on_echo REQUIRES `secrets:use` IN ADDITION TO
//     `secrets:write`. Widening the allowlist to a collector you control and
//     then exec'ing curl in a bound sandbox reads the plaintext — an allowlist
//     edit IS disclosure. requiredScope() answers with ONE action and cannot
//     see the body, so the second check lives here (scopes.ts:189-194 points
//     at this file for exactly that reason).
//  3. BUMP-AND-REWRAP IN ONE TRANSACTION. The AAD binds allow[]/headers[]/
//     on_echo (crypto.ts), so an UPDATE of any of them WITHOUT inserting a
//     freshly-sealed version makes every existing version permanently
//     undecryptable. That is the correct failure direction — a DB-write-only
//     attacker who appends a host gets a brick, not an exfil destination — but
//     it must be impossible to reach through this API. Every routing edit and
//     every rotation therefore does open → reseal → insert → retire → update
//     inside ONE db.transaction, and every write to org_secrets /
//     org_secret_versions in this file goes through the `tx` handle. The
//     structural test in secrets.route.test.ts pins that: there is no
//     `db.insert(orgSecretVersions)` / `db.update(orgSecrets)` anywhere.
//  4. allow[] IS EXACT HOSTNAMES ONLY. normalizeDomain() is reused for the
//     charset/length/IDN rules but its `*.` wildcard support is REFUSED here:
//     `*.s3.amazonaws.com`, `*.r2.dev`, `*.pages.dev` each hand an attacker a
//     destination he legitimately owns, which collapses the whole boundary.
//  5. EVERYTHING IS VALIDATED AT STORE TIME, never per request. A per-request
//     refusal keyed on the value's content (too long, not header-safe) is a
//     value oracle readable from inside the sandbox by anyone who can watch
//     which requests fail.
//
// ── Org-role gate, and why `secrets:use` alone is not enough ───────────────
// `POST /v1/auth/api-keys` has NO org-role gate: any plain member can mint
// themselves a key carrying `secrets:use`. So if bind were gated on the scope
// alone, a member would bind any org secret to their own sandbox and read the
// plaintext with one curl. Every MUTATING route here therefore additionally
// requires orgRole ∈ {owner, admin} — bindings included. Reads stay open to
// any member: they return metadata only.
//
// ── Org scoping is STRICTER than orgScope() ────────────────────────────────
// This file does NOT use orgScope() from _helpers. That helper widens a bare
// ADMIN_TOKEN to every org (`sqlExpr\`true\``), which is right for ops tooling
// over sandboxes and wrong for a credential inventory: there is no operator
// workflow that needs to resolve another tenant's secret by name, and values
// are never returned to anyone anyway. Resolution is always
// `eq(table.orgId, auth.orgId)`.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, asc, desc, eq, isNull, inArray, lt, sql as sqlExpr } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import {
  orgSecrets, orgSecretVersions, sandboxSecretBindings, SECRET_NAME_RE,
} from '../orgSecrets/schema';
import {
  MAX_SECRET_BYTES, canonicalAllow, canonicalHeaders, keyringConfigured,
  openSecret, sealSecret,
  type SecretCtx, type SecretEnvelopeV2, type SecretOnEcho,
} from '../orgSecrets/crypto';
import { mint } from '../orgSecrets/placeholder';
import { normalizeDomain } from './network';
import { audit } from '../audit';
import { scopeAllows } from '../scopes';
import type { AuthCtx } from '../auth';

// ---------------------------------------------------------------------------
// Limits + charsets. All of them are STORE-time (design v2 §3, §5).
// ---------------------------------------------------------------------------

/** Env-var-shaped identity key for a binding. Uppercase only, so it can never
 *  collide with the lowercase secret-name space and can never be mistaken for
 *  one in a log line. Not exported into the guest under this or any name — see
 *  the `envName` comment on sandbox_secret_bindings. */
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** Visible ASCII + SP/HTAB — the exact set network.ts allows in a header value
 *  a transform writes. CR and LF are excluded: the proxy `Set`s this value into
 *  a request header, and a CR/LF there terminates the header block early, which
 *  is request smuggling on a connection the PROXY owns. Checked once, here, so
 *  the datapath never has to refuse at request time. */
export const HEADER_SAFE_RE = /^[\t\x20-\x7e]*$/;

/** RFC 7230 token — a legal HTTP field name. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Header names a transform may never set. Same two classes as network.ts's
 *  FORBIDDEN_HEADERS (framing + proxy-hop auth); duplicated rather than
 *  imported because that constant is unexported and this file does not own
 *  network.ts. Keep the two lists in agreement. */
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade',
  'keep-alive', 'te', 'trailer', 'expect', 'proxy-authenticate',
  'proxy-authorization', 'proxy-connection',
]);

export const MAX_ALLOW_ENTRIES = 32;
export const MAX_HEADER_NAMES = 16;
/** ≤16 bindings per sandbox — v2 §0 caps the substitution work at ≤1
 *  occurrence per binding per request, i.e. ≤16 total. */
export const MAX_BINDINGS_PER_SANDBOX = 16;
const MAX_DESCRIPTION_CHARS = 500;
const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 200;

/** What a version's ciphertext column is overwritten WITH on delete.
 *
 *  Delete must be cryptographic, not a `deleted_at` flag: a soft-deleted
 *  ciphertext is a credential that still exists, still opens under the same
 *  key, and is still in every backup taken afterwards. `value_enc` is NOT NULL,
 *  so the erase writes this tombstone over the bytes rather than a NULL. It is
 *  deliberately un-openable: `openSecret` rejects it at the nonce-length check
 *  and `ERASED` is not a loadable kid.
 *
 *  Honest limit: Postgres MVCC keeps the superseded tuple until the table is
 *  vacuumed, and WAL/backups keep it longer. This erases the LIVE row, which is
 *  what the API can promise; storage-level shredding is a key-rotation job. */
export const ERASED_ENVELOPE: SecretEnvelopeV2 = { v: 2, kid: 'ERASED', n: '', c: '' };

// ---------------------------------------------------------------------------
// Input validation. Every one of these is a pure function so the tests can hit
// the boundary directly, and every message is a function of the FIELD, never of
// the value — an error that echoes the value is the oracle we are avoiding.
// ---------------------------------------------------------------------------

export class SecretInputError extends Error {
  status: 400 | 403 | 404 | 409;
  code: string;
  constructor(message: string, code = 'bad_request', status: 400 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = 'SecretInputError';
    this.code = code;
    this.status = status;
  }
}

/** Exact hostnames only — no `*.` wildcards, ever (design v2 §0). */
export function parseAllow(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new SecretInputError('allow must be an array of hostnames');
  if (raw.length === 0) {
    throw new SecretInputError('allow must name at least one destination hostname — a secret with no destination can never be spent');
  }
  if (raw.length > MAX_ALLOW_ENTRIES) {
    throw new SecretInputError(`allow accepts at most ${MAX_ALLOW_ENTRIES} hostnames (got ${raw.length})`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new SecretInputError('every allow entry must be a string hostname');
    const trimmed = entry.trim();
    // Refused BEFORE normalizeDomain, so the message names the real problem
    // rather than a charset complaint, and refused AGAIN on the output below so
    // the guarantee does not depend on normalizeDomain's parsing details.
    if (trimmed.startsWith('*')) {
      throw new SecretInputError(
        `wildcard allow entry ${JSON.stringify(entry)} is not permitted — list exact hostnames. ` +
        'A wildcard hands the holder every subdomain, including ones an attacker can register or write to.',
        'wildcard_allow_forbidden',
      );
    }
    let host: string;
    try { host = normalizeDomain(trimmed); }
    catch (e: any) { throw new SecretInputError(String(e?.message ?? e)); }
    if (host.startsWith('*.')) {
      throw new SecretInputError(`wildcard allow entry ${JSON.stringify(entry)} is not permitted — list exact hostnames`, 'wildcard_allow_forbidden');
    }
    out.push(host);
  }
  // Store exactly what the AAD binds: normalize → dedupe → sort.
  return canonicalAllow(out);
}

/** Request-header NAMES the proxy may Set the value into. */
export function parseHeaderNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new SecretInputError('headers must be an array of header names');
  if (raw.length === 0) {
    throw new SecretInputError('headers must name at least one request header — a secret with nowhere to land can never be spent');
  }
  if (raw.length > MAX_HEADER_NAMES) {
    throw new SecretInputError(`headers accepts at most ${MAX_HEADER_NAMES} names (got ${raw.length})`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new SecretInputError('every headers entry must be a string');
    const name = entry.trim().toLowerCase();
    if (!HEADER_NAME_RE.test(name)) {
      throw new SecretInputError(`invalid header name ${JSON.stringify(entry)} — RFC 7230 token characters only`);
    }
    if (FORBIDDEN_HEADERS.has(name)) {
      throw new SecretInputError(
        `header ${JSON.stringify(name)} cannot carry a secret — it controls message framing or the proxy hop, ` +
        'and overriding it desynchronizes the proxy↔origin stream',
        'forbidden_header',
      );
    }
    out.push(name);
  }
  return canonicalHeaders(out);
}

export function parseOnEcho(raw: unknown): SecretOnEcho {
  if (raw === 'block' || raw === 'redact') return raw;
  throw new SecretInputError("on_echo must be 'block' or 'redact'");
}

/**
 * The value. Length AND charset are settled here, once, at store time.
 *
 * The message never contains the value, its length, or which byte offended:
 * this endpoint is reachable by anyone who can write secrets, and a
 * value-shaped error message is the same oracle a per-request refusal would be.
 */
export function parseSecretValue(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new SecretInputError('value must be a non-empty string');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_SECRET_BYTES) {
    throw new SecretInputError(`value exceeds the ${MAX_SECRET_BYTES}-byte maximum`, 'value_too_large');
  }
  if (!HEADER_SAFE_RE.test(raw)) {
    throw new SecretInputError(
      'value must be printable ASCII, space or tab only — it is written verbatim into a request header, ' +
      'and CR/LF or a control byte there is request smuggling',
      'value_not_header_safe',
    );
  }
  return raw;
}

export function parseSecretName(raw: unknown): string {
  if (typeof raw !== 'string' || !SECRET_NAME_RE.test(raw)) {
    throw new SecretInputError(`name must match ${SECRET_NAME_RE} (lowercase, starts with a letter, ≤64 chars)`);
  }
  return raw;
}

export function parseEnvName(raw: unknown): string {
  if (typeof raw !== 'string' || !ENV_NAME_RE.test(raw)) {
    throw new SecretInputError(`env_name must match ${ENV_NAME_RE} (uppercase, starts with a letter or underscore, ≤64 chars)`);
  }
  return raw;
}

function parseDescription(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > MAX_DESCRIPTION_CHARS) {
    throw new SecretInputError(`description must be a string of at most ${MAX_DESCRIPTION_CHARS} characters`);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Authorization helpers
// ---------------------------------------------------------------------------

/**
 * Who may MUTATE org secrets: a platform admin, or an org owner/admin.
 *
 * Cookie sessions are unscoped (auth.scopes undefined ⇒ the /v1 scope gate
 * waves them through), so this org-role check is the ONLY thing between a plain
 * member and secret creation. It covers bindings too — see the header comment:
 * `POST /v1/auth/api-keys` lets any member mint themselves a `secrets:use` key,
 * so gating bind on the scope alone would be no gate at all.
 *
 * A userless `pt_live_` key (legacy keys minted with no user_id) has no
 * orgRole and is DENIED. Deliberate and fail-closed, matching api/audit.ts's
 * canReadAudit: an unattributable credential does not get the credential
 * surface.
 */
export function canManageSecrets(auth: AuthCtx): boolean {
  if (auth.role === 'host') return false;   // machine credential, never an operator
  if (auth.role === 'admin') return true;
  return auth.orgRole === 'owner' || auth.orgRole === 'admin';
}

/**
 * Does this credential hold `secrets:use`?
 *
 * Required IN ADDITION to `secrets:write` for any edit of allow[] / headers[] /
 * on_echo. Unscoped credentials (cookie session, ADMIN_TOKEN) are full access
 * by definition and pass here — they are gated by canManageSecrets instead.
 */
export function hasSecretsUse(auth: AuthCtx): boolean {
  if (auth.role === 'host') return false;
  if (!Array.isArray(auth.scopes)) return true;   // unscoped ⇒ full access
  return scopeAllows(auth.scopes, 'secrets', 'use');
}

/** Fields whose edit is disclosure, in every spelling the body may use. */
const ROUTING_KEYS = ['allow', 'headers', 'on_echo', 'onEcho'] as const;

/** True when the request body touches the routing decision at all.
 *  Keyed on PRESENCE, not on whether the value differs: "did my edit change
 *  anything?" must not be answerable by the shape of the 403. */
export function touchesRouting(body: Record<string, unknown>): boolean {
  return ROUTING_KEYS.some((k) => k in body);
}

// ---------------------------------------------------------------------------
// Shapes returned to callers. EXPLICIT projections — a drizzle row is never
// passed to c.json(), so `value_enc` (and anything added to those tables later)
// cannot leak by default.
// ---------------------------------------------------------------------------

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : (d == null ? null : String(d)));

type SecretRow = typeof orgSecrets.$inferSelect;
type BindingRow = typeof sandboxSecretBindings.$inferSelect;

export function publicSecret(s: SecretRow): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    description: s.description ?? null,
    current_gen: s.currentGen,
    allow: s.allow ?? [],
    headers: s.headers ?? [],
    on_echo: s.onEcho,
    created_at: iso(s.createdAt),
    created_by: s.createdBy ?? null,
    last_used_at: iso(s.lastUsedAt),
  };
}

/**
 * A binding, minus the placeholder.
 *
 * The placeholder is deliberately NOT returned. Under transform-only nothing
 * outside the control plane and the host proxy has any use for it: the guest
 * never sees it, and the tenant never writes it anywhere. It is a bearer
 * capability for its sandbox, so "no legitimate consumer" settles it.
 */
export function publicBinding(b: BindingRow): Record<string, unknown> {
  return {
    id: b.id,
    sandbox_id: b.sandboxId,
    secret_id: b.secretId,
    env_name: b.envName,
    created_at: iso(b.createdAt),
    revoked_at: iso(b.revokedAt),
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** The AAD context for a (secret row, gen) pair. One definition, so the seal
 *  side and the open side can never disagree about what is bound. */
function ctxFor(
  s: { orgId: string; id: string; allow: string[] | null; headers: string[] | null; onEcho: SecretOnEcho },
  gen: number,
): SecretCtx {
  return {
    purpose: 'org_secret.value',
    orgId: s.orgId,
    secretId: s.id,
    gen,
    allow: s.allow ?? [],
    headers: s.headers ?? [],
    onEcho: s.onEcho,
  };
}

const sameList = (a: readonly string[], b: readonly string[] | null | undefined): boolean =>
  a.length === (b?.length ?? 0) && a.every((x, i) => x === b![i]);

/** Live-binding sandbox ids for a secret. The fan-out set for an epoch bump. */
async function liveBindingSandboxIds(tx: any, secretId: string): Promise<string[]> {
  const rows: Array<{ sandboxId: string }> = await tx.select({ sandboxId: sandboxSecretBindings.sandboxId })
    .from(sandboxSecretBindings)
    .where(and(eq(sandboxSecretBindings.secretId, secretId), isNull(sandboxSecretBindings.revokedAt)));
  return [...new Set(rows.map((r) => r.sandboxId))];
}

/**
 * Bump `sandboxes.secrets_epoch` for every affected sandbox, in the SAME
 * transaction as the change that affected it. The host zeroizes and re-leases
 * on the next epoch it sees, so a revoked or rotated credential cannot survive
 * in an armed proxy.
 *
 * Incremented in SQL (`secrets_epoch + 1`), never read-modify-written in JS: two
 * concurrent unbinds on the same sandbox would otherwise both read N and both
 * write N+1, and a host that already saw N+1 would never re-lease.
 */
async function bumpSecretsEpoch(tx: any, sandboxIds: string[]): Promise<void> {
  if (sandboxIds.length === 0) return;
  await tx.update(sandboxes)
    .set({ secretsEpoch: sqlExpr`${sandboxes.secretsEpoch} + 1` })
    .where(inArray(sandboxes.id, sandboxIds));
}

/**
 * Map a Postgres unique violation onto the refusal that names the real cause.
 *
 * The in-handler pre-checks (held behind a FOR UPDATE row lock) are what
 * normally answer these; the indexes are the backstop for the one path a lock
 * cannot serialize — two writers on two different rows racing for the same
 * name. Answering every 23505 with one generic message would report a binding
 * collision as a name collision, so each constraint gets its own answer.
 */
function uniqueViolation(e: any): { error: string; code: string } | null {
  if (String(e?.code ?? '') !== '23505') return null;
  const constraint = String(e?.constraint_name ?? e?.constraint ?? '');
  if (constraint.includes('sandbox_env')) {
    return { error: 'this sandbox already has a live binding under that env_name', code: 'env_name_conflict' };
  }
  if (constraint.includes('placeholder')) {
    // 130 bits from a CSPRNG: this is not reachable in practice. It is answered
    // rather than 500'd so the one-in-2^65 case is a retryable client error.
    return { error: 'binding token collision — retry', code: 'placeholder_collision' };
  }
  return { error: 'that name is already in use in this organization', code: 'name_conflict' };
}

/** Wrap a handler so a validation refusal is a clean 4xx instead of a 500. */
const handle = (fn: (c: any) => Promise<Response>) => async (c: any): Promise<Response> => {
  try {
    return await fn(c);
  } catch (e: any) {
    if (e instanceof SecretInputError) return c.json({ error: e.message, code: e.code }, e.status);
    const dup = uniqueViolation(e);
    if (dup) return c.json(dup, 409);
    throw e;
  }
};

async function jsonBody(c: any): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

const forbidden = (c: any, message: string, code = 'forbidden') => c.json({ error: message, code }, 403);
const notFound = (c: any) => c.json({ error: 'secret not found', code: 'not_found' }, 404);

const isSecretId = (id: string): boolean => /^sec_[0-9A-HJKMNP-TV-Z]{26}$/.test(id);
const isBindingId = (id: string): boolean => /^sb_[0-9A-HJKMNP-TV-Z]{26}$/.test(id);

/** Owner/admin gate, phrased identically everywhere it is applied. */
function denyUnlessManager(c: any, auth: AuthCtx): Response | null {
  if (canManageSecrets(auth)) return null;
  return forbidden(c, 'org owners and admins only — managing org secrets is not a member capability', 'owner_admin_only');
}

/** The second scope check rule 2 exists for. */
function denyRoutingEditWithoutUse(c: any, auth: AuthCtx): Response | null {
  if (hasSecretsUse(auth)) return null;
  return c.json({
    error: "editing allow/headers/on_echo requires the 'secrets:use' scope in addition to 'secrets:write' — " +
      'widening the allowlist to a destination you control discloses the value',
    code: 'insufficient_scope',
    required: 'secrets:use',
  }, 403);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const secretsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Rule 1's transport half. Set on EVERY response including errors and the
  // 503 below, so no intermediary or browser retains a secrets response.
  .use('*', async (c, next) => {
    await next();
    try { c.res.headers.set('Cache-Control', 'no-store'); } catch { /* response already sent */ }
  })

  // The keyring is the feature switch. Without PT_SECRETS_ACTIVE_KID +
  // PT_SECRETS_KEY_<KID> nothing here can seal or open anything, so say so
  // once, loudly, instead of failing at the first write with a crypto error.
  .use('*', async (c, next) => {
    if (!keyringConfigured()) {
      return c.json({
        error: 'org secrets are not configured on this control plane — set PT_SECRETS_ACTIVE_KID and PT_SECRETS_KEY_<KID>',
        code: 'secrets_unavailable',
      }, 503);
    }
    await next();
  })

  // ── bindings ─────────────────────────────────────────────────────────────
  // Registered BEFORE the /:id routes so `bindings` can never be read as a
  // secret id, whatever the router's precedence rules happen to be.
  //
  // Graded `secrets:use` by requiredScope() (scopes.ts) because binding is what
  // ARMS the proxy to write the plaintext onto a sandbox's requests — the one
  // action whose misuse discloses a credential and cannot be undone by
  // revoking the key.
  .post('/bindings', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;

    const body = await jsonBody(c);
    const sandboxId = typeof body.sandbox_id === 'string' ? body.sandbox_id
      : (typeof body.sandboxId === 'string' ? body.sandboxId : '');
    if (!sandboxId) throw new SecretInputError('sandbox_id is required');
    const envName = parseEnvName(body.env_name ?? body.envName);
    const secretRef = body.secret_id ?? body.secretId ?? body.secret ?? body.name;
    if (typeof secretRef !== 'string' || secretRef.length === 0) {
      throw new SecretInputError('secret_id (or secret name) is required');
    }

    const out = await db.transaction(async (tx) => {
      // Lock the secret so a concurrent DELETE cannot land between the
      // existence check and the binding insert — a binding to an erased secret
      // is a lease request the host can never satisfy.
      const [sec] = await tx.select().from(orgSecrets)
        .where(and(
          isSecretId(secretRef) ? eq(orgSecrets.id, secretRef) : eq(orgSecrets.name, secretRef),
          eq(orgSecrets.orgId, auth.orgId),          // resolution is ALWAYS in-org
          isNull(orgSecrets.deletedAt),
        )).limit(1).for('update');
      if (!sec) return { kind: 'no_secret' as const };

      // Lock the sandbox row too: it serializes concurrent binds for the same
      // sandbox, which is what makes the cap check and the (sandbox, env)
      // uniqueness check below race-free rather than merely usually-right.
      const [sbx] = await tx.select({ id: sandboxes.id, state: sandboxes.state })
        .from(sandboxes)
        .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.orgId, auth.orgId), isNull(sandboxes.deletedAt)))
        .limit(1).for('update');
      if (!sbx) return { kind: 'no_sandbox' as const };
      if (sbx.state === 'deleted') return { kind: 'no_sandbox' as const };

      const live = await tx.select({ id: sandboxSecretBindings.id, envName: sandboxSecretBindings.envName })
        .from(sandboxSecretBindings)
        .where(and(eq(sandboxSecretBindings.sandboxId, sandboxId), isNull(sandboxSecretBindings.revokedAt)));
      if (live.some((b: { envName: string }) => b.envName === envName)) return { kind: 'env_taken' as const };
      if (live.length >= MAX_BINDINGS_PER_SANDBOX) return { kind: 'cap' as const, count: live.length };

      const [created] = await tx.insert(sandboxSecretBindings).values({
        id: `sb_${ulid()}`, sandboxId, orgId: auth.orgId, secretId: sec.id, envName,
        placeholder: mint(),
      }).returning();
      await bumpSecretsEpoch(tx, [sandboxId]);
      return { kind: 'ok' as const, secret: sec, binding: created as BindingRow };
    });

    if (out.kind === 'no_secret') return notFound(c);
    if (out.kind === 'no_sandbox') return c.json({ error: 'sandbox not found', code: 'not_found' }, 404);
    if (out.kind === 'env_taken') {
      return c.json({ error: `this sandbox already has a live binding named ${envName}`, code: 'env_name_conflict' }, 409);
    }
    if (out.kind === 'cap') {
      return c.json({
        error: `a sandbox may hold at most ${MAX_BINDINGS_PER_SANDBOX} secret bindings (it has ${out.count})`,
        code: 'binding_limit',
      }, 409);
    }

    await audit(c, 'secret.bind', {
      resourceType: 'secret', resourceId: out.secret.id, sync: true,
      metadata: { binding_id: out.binding.id, sandbox_id: sandboxId, env_name: envName, name: out.secret.name },
    });
    return c.json(publicBinding(out.binding), 201);
  }))

  .delete('/bindings/:id', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const id = c.req.param('id');
    if (!isBindingId(id)) return c.json({ error: 'binding not found', code: 'not_found' }, 404);

    const out = await db.transaction(async (tx) => {
      const [b] = await tx.select().from(sandboxSecretBindings)
        .where(and(
          eq(sandboxSecretBindings.id, id),
          eq(sandboxSecretBindings.orgId, auth.orgId),
          isNull(sandboxSecretBindings.revokedAt),
        )).limit(1).for('update');
      if (!b) return null;
      const revokedAt = new Date();
      await tx.update(sandboxSecretBindings).set({ revokedAt })
        .where(eq(sandboxSecretBindings.id, id));
      // Same transaction as the revoke: an epoch that lags the revoke is a
      // window in which the host keeps serving the credential.
      await bumpSecretsEpoch(tx, [b.sandboxId]);
      return { ...b, revokedAt } as BindingRow;
    });
    if (!out) return c.json({ error: 'binding not found', code: 'not_found' }, 404);

    await audit(c, 'secret.unbind', {
      resourceType: 'secret', resourceId: out.secretId, sync: true,
      metadata: { binding_id: out.id, sandbox_id: out.sandboxId, env_name: out.envName },
    });
    return c.json(publicBinding(out));
  }))

  // ── create ───────────────────────────────────────────────────────────────
  // secrets:write (route gate) + owner/admin (here). The value goes in and is
  // never returned; the response is the same projection GET returns.
  .post('/', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;

    const body = await jsonBody(c);
    const name = parseSecretName(body.name);
    const description = parseDescription(body.description);
    const value = parseSecretValue(body.value);
    const allow = parseAllow(body.allow);
    const headers = parseHeaderNames(body.headers);
    const onEcho = body.on_echo === undefined && body.onEcho === undefined
      ? ('block' as SecretOnEcho)
      : parseOnEcho(body.on_echo ?? body.onEcho);

    const id = `sec_${ulid()}`;
    const gen = 1;
    // Sealed OUTSIDE the transaction on purpose: it needs no row, and a failed
    // seal (bad keyring) should not have opened one.
    const envelope = sealSecret(value, ctxFor({ orgId: auth.orgId, id, allow, headers, onEcho }, gen));

    const row: SecretRow = await db.transaction(async (tx) => {
      const [created] = await tx.insert(orgSecrets).values({
        id, orgId: auth.orgId, name, description,
        currentGen: gen, allow, headers, onEcho,
        createdBy: auth.userId ?? null,
      }).returning();
      await tx.insert(orgSecretVersions).values({
        secretId: id, gen, valueEnc: envelope, createdBy: auth.userId ?? null,
      });
      return created;
    });

    await audit(c, 'secret.create', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: { name, gen, allow, headers, on_echo: onEcho },
    });
    return c.json(publicSecret(row), 201);
  }))

  // ── list (cursor-paginated) ──────────────────────────────────────────────
  // Cursor is the last id of the previous page. Ids are ULIDs, so id DESC is
  // creation order and `id < cursor` is a stable page boundary that cannot
  // skip or repeat a row when the set changes underneath (offset can do both).
  .get('/', handle(async (c) => {
    const auth = c.get('auth');
    const limitRaw = parseInt(c.req.query('limit') ?? '', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), LIST_MAX_LIMIT) : LIST_DEFAULT_LIMIT;
    const cursor = c.req.query('cursor');
    if (cursor !== undefined && !isSecretId(cursor)) throw new SecretInputError('cursor must be a secret id from a previous page');

    const where = cursor
      ? and(eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt), lt(orgSecrets.id, cursor))
      : and(eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt));
    const rows = await db.select().from(orgSecrets).where(where)
      .orderBy(desc(orgSecrets.id)).limit(limit + 1);

    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? page[page.length - 1]?.id ?? null : null;

    // `total` counts the whole live set, NOT the page — deliberately without
    // the cursor predicate, so paging through does not watch it count down.
    // One extra count() per list call; this is not a hot path and a cursor API
    // that cannot answer "how many do I have" pushes every caller into
    // fetching all pages to find out.
    const [counted] = await db.select({ n: sqlExpr<number>`count(*)::int` })
      .from(orgSecrets)
      .where(and(eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)));

    return c.json({ items: page.map(publicSecret), total: counted?.n ?? 0, cursor: nextCursor });
  }))

  // ── metadata ─────────────────────────────────────────────────────────────
  .get('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const [s] = await db.select().from(orgSecrets)
      .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
      .limit(1);
    if (!s) return notFound(c);
    const bindings = await db.select().from(sandboxSecretBindings)
      .where(and(
        eq(sandboxSecretBindings.secretId, id),
        eq(sandboxSecretBindings.orgId, auth.orgId),
        isNull(sandboxSecretBindings.revokedAt),
      )).orderBy(asc(sandboxSecretBindings.id)).limit(MAX_BINDINGS_PER_SANDBOX * 16);
    return c.json({ ...publicSecret(s), bindings: bindings.map(publicBinding) });
  }))

  // ── update ───────────────────────────────────────────────────────────────
  // Rule 2 and rule 3 both live here.
  //
  // name/description are metadata: a plain UPDATE, no version bump (`name` is
  // deliberately NOT in the AAD so a rename cannot brick decryption).
  //
  // allow/headers/on_echo are the ROUTING DECISION: they are in the AAD, so an
  // UPDATE without a fresh seal orphans every existing version. The routing
  // branch therefore opens the live version, reseals the plaintext under the
  // NEW routing at gen+1, inserts it, retires the old gen and repoints
  // current_gen — all inside one transaction, with the epoch fan-out.
  .patch('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;

    const body = await jsonBody(c);
    if (touchesRouting(body)) {
      const d = denyRoutingEditWithoutUse(c, auth);
      if (d) return d;
    }
    // Everything the caller sent is validated BEFORE a transaction opens, so a
    // 400 never holds a row lock.
    const wantName = 'name' in body ? parseSecretName(body.name) : undefined;
    const wantDescription = 'description' in body ? parseDescription(body.description) : undefined;
    const wantAllow = 'allow' in body ? parseAllow(body.allow) : undefined;
    const wantHeaders = 'headers' in body ? parseHeaderNames(body.headers) : undefined;
    const wantOnEcho = ('on_echo' in body || 'onEcho' in body) ? parseOnEcho(body.on_echo ?? body.onEcho) : undefined;
    if (wantName === undefined && wantDescription === undefined && wantAllow === undefined
        && wantHeaders === undefined && wantOnEcho === undefined) {
      throw new SecretInputError('nothing to update — send name, description, allow, headers or on_echo');
    }

    const out = await db.transaction(async (tx) => {
      const [sec] = await tx.select().from(orgSecrets)
        .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
        .limit(1).for('update');
      if (!sec) return { kind: 'not_found' as const };

      const nextAllow = wantAllow ?? canonicalAllow(sec.allow ?? []);
      const nextHeaders = wantHeaders ?? canonicalHeaders(sec.headers ?? []);
      const nextOnEcho = wantOnEcho ?? sec.onEcho;
      const routingChanged = !sameList(nextAllow, sec.allow)
        || !sameList(nextHeaders, sec.headers)
        || nextOnEcho !== sec.onEcho;

      const meta: Partial<SecretRow> = {};
      if (wantName !== undefined) meta.name = wantName;
      if (wantDescription !== undefined) meta.description = wantDescription;

      if (!routingChanged) {
        if (Object.keys(meta).length > 0) {
          await tx.update(orgSecrets).set(meta).where(eq(orgSecrets.id, sec.id));
        }
        return { kind: 'ok' as const, row: { ...sec, ...meta } as SecretRow, gen: sec.currentGen, rewrapped: false };
      }

      // BUMP AND REWRAP — the whole reason this is a transaction.
      const oldGen = sec.currentGen;
      const [live] = await tx.select().from(orgSecretVersions)
        .where(and(eq(orgSecretVersions.secretId, sec.id), eq(orgSecretVersions.gen, oldGen)))
        .limit(1).for('update');
      if (!live) return { kind: 'no_version' as const };

      // Opens under the OLD routing (that is what the old AAD binds), reseals
      // under the NEW one. If either half throws, the transaction rolls back
      // and the row keeps an allowlist its ciphertext still authenticates.
      const plaintext = openSecret(live.valueEnc, ctxFor(sec, oldGen));
      const newGen = oldGen + 1;
      const rewrapped = sealSecret(
        plaintext,
        ctxFor({ orgId: sec.orgId, id: sec.id, allow: nextAllow, headers: nextHeaders, onEcho: nextOnEcho }, newGen),
      );

      await tx.insert(orgSecretVersions).values({
        secretId: sec.id, gen: newGen, valueEnc: rewrapped, createdBy: auth.userId ?? null,
      });
      await tx.update(orgSecretVersions).set({ retiredAt: new Date() })
        .where(and(eq(orgSecretVersions.secretId, sec.id), eq(orgSecretVersions.gen, oldGen)));
      await tx.update(orgSecrets)
        .set({ ...meta, allow: nextAllow, headers: nextHeaders, onEcho: nextOnEcho, currentGen: newGen })
        .where(eq(orgSecrets.id, sec.id));
      await bumpSecretsEpoch(tx, await liveBindingSandboxIds(tx, sec.id));

      return {
        kind: 'ok' as const,
        row: { ...sec, ...meta, allow: nextAllow, headers: nextHeaders, onEcho: nextOnEcho, currentGen: newGen } as SecretRow,
        gen: newGen,
        rewrapped: true,
      };
    });

    if (out.kind === 'not_found') return notFound(c);
    if (out.kind === 'no_version') {
      return c.json({ error: 'secret has no live version — it cannot be edited', code: 'no_live_version' }, 409);
    }

    await audit(c, 'secret.update', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: {
        name: out.row.name, gen: out.gen, rewrapped: out.rewrapped,
        allow: out.row.allow, headers: out.row.headers, on_echo: out.row.onEcho,
      },
    });
    return c.json(publicSecret(out.row));
  }))

  // ── rotate ───────────────────────────────────────────────────────────────
  // A new VALUE at gen+1, same routing. Bindings — and therefore placeholders —
  // are untouched, so a rotation is invisible to every armed sandbox except as
  // an epoch bump that makes it re-lease.
  .post('/:id/versions', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;

    const body = await jsonBody(c);
    const value = parseSecretValue(body.value);

    const out = await db.transaction(async (tx) => {
      const [sec] = await tx.select().from(orgSecrets)
        .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
        .limit(1).for('update');
      if (!sec) return { kind: 'not_found' as const };

      const oldGen = sec.currentGen;
      const newGen = oldGen + 1;
      const envelope = sealSecret(value, ctxFor(sec, newGen));

      await tx.insert(orgSecretVersions).values({
        secretId: sec.id, gen: newGen, valueEnc: envelope, createdBy: auth.userId ?? null,
      });
      await tx.update(orgSecretVersions).set({ retiredAt: new Date() })
        .where(and(eq(orgSecretVersions.secretId, sec.id), eq(orgSecretVersions.gen, oldGen)));
      await tx.update(orgSecrets).set({ currentGen: newGen }).where(eq(orgSecrets.id, sec.id));
      await bumpSecretsEpoch(tx, await liveBindingSandboxIds(tx, sec.id));

      return { kind: 'ok' as const, row: { ...sec, currentGen: newGen } as SecretRow };
    });

    if (out.kind === 'not_found') return notFound(c);

    await audit(c, 'secret.rotate', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: { name: out.row.name, gen: out.row.currentGen },
    });
    return c.json(publicSecret(out.row));
  }))

  // ── delete ───────────────────────────────────────────────────────────────
  // ERASES the ciphertext. A soft delete alone is not cryptographic deletion:
  // the credential would still exist, still open under the same key, and still
  // be in every backup taken afterwards.
  .delete('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;

    const out = await db.transaction(async (tx) => {
      const [sec] = await tx.select().from(orgSecrets)
        .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
        .limit(1).for('update');
      if (!sec) return null;

      // Read the fan-out BEFORE revoking — after the revoke the live-binding
      // query returns nothing and the epoch bump would silently no-op, leaving
      // every armed host serving a credential that no longer exists.
      const affected = await liveBindingSandboxIds(tx, sec.id);

      await tx.update(sandboxSecretBindings).set({ revokedAt: new Date() })
        .where(and(eq(sandboxSecretBindings.secretId, sec.id), isNull(sandboxSecretBindings.revokedAt)));
      await tx.update(orgSecretVersions).set({ valueEnc: ERASED_ENVELOPE })
        .where(eq(orgSecretVersions.secretId, sec.id));
      await tx.update(orgSecrets).set({ deletedAt: new Date() }).where(eq(orgSecrets.id, sec.id));
      await bumpSecretsEpoch(tx, affected);

      return { sec, affected };
    });
    if (!out) return notFound(c);

    await audit(c, 'secret.delete', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: { name: out.sec.name, gen: out.sec.currentGen, bindings_revoked_on: out.affected.length },
    });
    return c.json({ id, name: out.sec.name, deleted: true, value_erased: true });
  }));
