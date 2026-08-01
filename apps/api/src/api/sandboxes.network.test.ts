// POST/GET /v1/sandboxes/:id/network — the write path, at route level.
//
// The REAL handlers run over a stubbed DB whose selects are dispatched per TABLE
// and whose updates/execute()s are recorded WITH the handle that issued them
// ('db' or 'tx'). That last part is the point of this file: three of the four
// properties under test are statements about ORDER and about WHICH connection
// did what, and none of them is visible from a response body.
//
// What is pinned here, and what each one broke when it was missing:
//   1. the whole apply runs under ONE per-sandbox advisory lock, held across the
//      host round trip — without it a concurrent pusher re-applies the policy
//      this call is replacing, AFTER it lands, and the control fails OPEN while
//      answering 200 {ok:true}
//   2. the row is updated only AFTER the host confirms — a stored policy the
//      datapath never installed is replayed by every later start, so the lie
//      becomes permanent
//   3. `metadata` is written with a jsonb MERGE — a whole-object write reverts
//      anything else committed during that window, and `revoked_generations`
//      (DELETE /:id/expose/:port, which kills a leaked preview-URL token) is one
//      of them
//   4. a policy that would leave an attached org-secret binding unarmable is
//      REFUSED — the host answers an unarmable binding by refusing the whole
//      lease while the derived rule still writes the placeholder, so every
//      request to that hostname 503s forever
//
// Run: cd apps/api && bun test src/api/sandboxes.network.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL, Param, getTableName } from 'drizzle-orm';
import { sandboxes } from '../db/schema';
import { orgSecrets, sandboxSecretBindings } from '../orgSecrets/schema';
import { ALL_TRAFFIC } from './network';

// ── the recorder ────────────────────────────────────────────────────────────

type Row = Record<string, any>;
const tableName = (t: any) => {
  try { return getTableName(t); } catch { return 'other'; }
};

/** Queued select results, per table. Consumed in order. */
let selects: Record<string, Row[][]> = {};
/** Every select actually issued, per table — so a test can assert a read the
 *  handler must NOT have made (the no-binding fast path). */
let reads: string[] = [];
let updates: Array<{ table: string; via: string; set: Record<string, any>; sql: Record<string, { text: string; params: any[] }> }> = [];
let executed: Array<{ via: string; text: string; params: any[] }> = [];
let enqueued: Array<{ hostId: string; sandboxId?: string | null; op: string; payload: any }> = [];
/** Ordered trace of the things whose ORDER is the property under test. */
let trace: string[] = [];

/** Flatten a drizzle sql`` node to text + params.
 *
 *  A `sql` template keeps its interpolations as RAW values in queryChunks (they
 *  only become Params when the driver builds the query), so anything that is
 *  not a StringChunk, a column or a nested SQL is a bound parameter. Getting
 *  that wrong reads as "the statement mentions nothing", which would make the
 *  no-clobber assertions below pass vacuously. */
function render(node: any): { text: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];
  const bind = (v: any) => { params.push(v); parts.push(`$${params.length}`); };
  const walk = (n: any): void => {
    if (n == null) return;
    if (n instanceof SQL) { (n.queryChunks ?? []).forEach((c: any) => walk(c)); return; }
    if (n instanceof Param) { bind(n.value); return; }
    if (typeof n === 'object' && n.table && n.name) { parts.push(`"${tableName(n.table)}"."${n.name}"`); return; }
    if (typeof n === 'object' && Array.isArray(n.value)) { parts.push(n.value.join('')); return; }  // StringChunk
    bind(n);
  };
  walk(node);
  return { text: parts.join(''), params };
}

const take = (t: string) => { reads.push(t); return (selects[t] ??= []).shift() ?? []; };

function mkHandle(via: string) {
  const select = () => {
    let tbl = 'other';
    const chain: any = {
      from(t: any) { tbl = tableName(t); return chain; },
      where() { return chain; },
      orderBy() { return chain; },
      limit() { return Promise.resolve(take(tbl)); },
      for() { return chain; },
      then(res: any, rej: any) { return Promise.resolve(take(tbl)).then(res, rej); },
    };
    return chain;
  };
  return {
    select,
    insert: (t: any) => ({ values: async () => undefined, returning: () => Promise.resolve([]) }),
    update: (t: any) => ({
      set: (v: Row) => ({
        where: async () => {
          const sql: Record<string, { text: string; params: any[] }> = {};
          for (const [k, val] of Object.entries(v)) if (val instanceof SQL) sql[k] = render(val);
          updates.push({ table: tableName(t), via, set: v, sql });
          trace.push(`update:${tableName(t)}:${via}`);
        },
      }),
    }),
    delete: () => ({ where: async () => undefined }),
    execute: async (q: any) => {
      const r = render(q);
      executed.push({ via, ...r });
      if (/pg_advisory_xact_lock/.test(r.text)) trace.push(`lock:${via}:${r.params[0]}`);
      return [];
    },
  };
}

const dbFake: any = {
  ...mkHandle('db'),
  transaction: async (cb: any) => cb(mkHandle('tx')),
};
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

// ── collaborators ───────────────────────────────────────────────────────────

let applyResult: any = { status: 'done', result: { v: 2 } };
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (a: any) => { enqueued.push(a); trace.push('enqueue'); return `cmd_${enqueued.length}`; },
}));

const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,                       // orgScope must stay REAL: it is the tenant boundary
  waitForCommand: async () => { trace.push('host-applied'); return applyResult; },
}));

let audits: string[] = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string) => { audits.push(action); },
}));

const { sandboxesRoute } = await import('./sandboxes');

// ── app + fixtures ──────────────────────────────────────────────────────────

const ORG = 'org_net';
const ID = 'sbx_net1';
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

/** A policy that CAN carry a credential for api.stripe.com. */
const CARRYING = {
  v: 2, allow: [], deny: [ALL_TRAFFIC], domains: ['api.stripe.com'],
  allowDns: ['1.1.1.1/32', '8.8.8.8/32'], rules: [], proxy: true,
};

/** The metadata of a sandbox that ALSO holds state this handler never looks at:
 *  a revoked preview-URL generation, and an unrelated key. Both must survive. */
const OTHER_STATE = {
  revoked_generations: { '3000': 7 },
  agent: { at: '2026-07-30T00:00:00Z', ready: true },
};

const PLACEHOLDER = 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123';
const BINDING = { id: 'sb_1', sandboxId: ID, secretId: 'sec_1', placeholder: PLACEHOLDER };
const SECRET = { id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] };

function seedSandbox(over: Row = {}) {
  const row = {
    id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null,
    exposedPorts: [3000, 8080],
    metadata: { network: { ...CARRYING, applied_at: '2026-07-01T00:00:00Z' }, ...OTHER_STATE },
    ...over,
  };
  selects.sandboxes = [[row], [row], [row]];   // loadSbx and/or the locked re-read
  return row;
}

/** Seed the two reads the binding derive makes. Absent ⇒ no bindings. */
function seedBinding() {
  selects[getTableName(sandboxSecretBindings)] = [[BINDING], [BINDING]];
  selects[getTableName(orgSecrets)] = [[SECRET], [SECRET]];
}

const req = (method: string, path: string, body?: any) => {
  currentAuth = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const jsonOf = async (r: Response) => (await r.json()) as any;
const metaUpdate = () => updates.find((u) => u.table === 'sandboxes' && 'metadata' in u.set);

beforeEach(() => {
  selects = {}; reads = []; updates = []; executed = []; enqueued = []; trace = []; audits = [];
  applyResult = { status: 'done', result: { v: 2 } };
});

// ── 1. the lock, and what it is held across ─────────────────────────────────

test('the apply runs under the per-sandbox policy lock, held across the host round trip', async () => {
  seedSandbox();
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);

  const locks = executed.filter((e) => /pg_advisory_xact_lock/.test(e.text));
  expect(locks.length, 'exactly one lock acquisition').toBe(1);
  expect(locks[0].params).toEqual([`sbx-policy:${ID}`]);
  // hashtext(<text>) — the same shape the spawn path uses, so an operator
  // reading pg_locks sees one namespace for the whole control plane.
  expect(locks[0].text).toContain('hashtext');
  // Transaction-scoped, never session-scoped: a session lock on a pooled
  // connection is not guaranteed to be released by the same connection.
  expect(locks[0].text).not.toMatch(/pg_advisory_lock\(/);

  // The lock, the read, the push, the host's confirm and the write are ONE
  // transaction on ONE handle. If the lock is released at the enqueue, ordering
  // the reads is all it buys: two pushers can still have their commands run by
  // the host in the other order, and the loser's bytes are what stays installed.
  expect(trace).toEqual([`lock:tx:sbx-policy:${ID}`, 'enqueue', 'host-applied', 'update:sandboxes:tx']);
  expect(metaUpdate()!.via).toBe('tx');
});

test('the row is updated only AFTER the host confirms — a timeout writes nothing', async () => {
  seedSandbox();
  applyResult = null;                                   // waitForCommand gave up
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status).toBe(504);
  expect((await jsonOf(r)).code).toBe('network_apply_timeout');
  // A stored policy the datapath never installed is what every later start and
  // migration replays, so the lie would become permanent.
  expect(metaUpdate()).toBeUndefined();
});

test('a host that FAILS the apply leaves the stored policy alone', async () => {
  seedSandbox();
  applyResult = { status: 'failed', errorMessage: 'nft: no such chain' };
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status).toBe(500);
  expect(metaUpdate()).toBeUndefined();
});

// ── 2. the metadata write is a MERGE ────────────────────────────────────────

test('metadata is written with a jsonb merge, so a concurrent revoked_generations bump survives', async () => {
  seedSandbox();
  expect((await req('POST', `/${ID}/network`, { allow_internet_access: false })).status).toBe(200);

  const u = metaUpdate()!;
  // A plain object here is a read-modify-write across the ~15s host round trip:
  // whatever else committed to this row in that window is silently reverted.
  expect(u.set.metadata instanceof SQL, 'metadata must be a SQL merge expression').toBe(true);
  const { text, params } = u.sql.metadata;
  expect(text).toContain('"sandboxes"."metadata"');      // composed FROM the live row
  expect(text).toContain('||');
  expect(text).toContain("- 'egress'");                  // the legacy shape still goes

  // The ONLY thing this statement carries is the tenant's new policy. It cannot
  // rewrite `revoked_generations` (a revoked preview-URL token becoming valid
  // again) or `agent` (the heartbeat writer's field) because it never mentions
  // them.
  expect(params.length).toBe(1);
  const written = JSON.parse(params[0]);
  expect(Object.keys(written)).toEqual(['network']);
  expect(written.network.deny).toEqual([ALL_TRAFFIC]);
  expect(typeof written.network.applied_at).toBe('string');
  expect(JSON.stringify(params)).not.toContain('revoked_generations');
  expect(JSON.stringify(params)).not.toContain('agent');
});

test('DELETE /:id/expose/:port bumps the generation with a jsonb merge too', async () => {
  seedSandbox({
    metadata: {
      network: { ...CARRYING, applied_at: '2026-07-01T00:00:00Z' },
      exposures: { '3000': { public: false, has_token: true, generation: 2 } },
      ...OTHER_STATE,
    },
  });
  const r = await req('DELETE', `/${ID}/expose/3000`);
  expect(r.status).toBe(200);

  const u = metaUpdate()!;
  // Same hazard in the other direction: this handler's own read-modify-write
  // reverted the `network` key a concurrent POST /:id/network had just stored,
  // so a lockdown the API reported as applied silently vanished from the row.
  expect(u.set.metadata instanceof SQL, 'metadata must be a SQL merge expression').toBe(true);
  const { text, params } = u.sql.metadata;
  expect(text).toContain('"sandboxes"."metadata"');
  expect(text).toContain('revoked_generations');
  expect(text).toContain('greatest');                     // never lowers the counter
  expect(params).toContain('3000');
  // Nothing else on the row is even named, so nothing else can be lost.
  expect(JSON.stringify(params)).not.toContain('network');
  expect(u.set.exposedPorts).toEqual([8080]);
});

// ── 3. a policy edit cannot disarm an attached credential ───────────────────

test('POST /:id/network that drops the default-deny is REFUSED while a secret is bound', async () => {
  seedSandbox();
  seedBinding();
  // The one-liner a plain member — or the sandbox-scoped key inside the guest —
  // could send. `sandboxes:write` is all it takes, and only an org owner/admin
  // was ever allowed to attach the credential it disarms.
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: true });
  expect(r.status).toBe(409);
  const body = await jsonOf(r);
  expect(body.code).toBe('policy_cannot_carry_secret');
  expect(body.required.join(' ')).toContain(ALL_TRAFFIC);
  // The hostname is REPORTED (it is what is at stake) but is no longer one of
  // the things the caller has to fix — the merge derives it.
  expect(body.required.length).toBe(1);
  expect(body.secret_allow).toEqual(['api.stripe.com']);
  // Refused BEFORE the host is touched and before anything is stored: the old
  // behaviour was 200 {ok:true} plus an indefinite 503 on every HTTPS request to
  // api.stripe.com, with nothing connecting the two.
  expect(enqueued).toEqual([]);
  expect(metaUpdate()).toBeUndefined();
});

// A policy that keeps deny-all but never names the secret's host used to be
// refused with "add api.stripe.com to allow_out". It is now ACCEPTED, and the
// hostname (plus the resolvers needed to look it up) is merged into the pushed
// policy — the tenant's stored policy is left exactly as they wrote it.
test('a policy that keeps deny-all but drops the hostname is merged, not refused', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.openai.com'] },
  });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const payload = enqueued[0].payload;
  expect(payload.domains).toEqual(['api.openai.com', 'api.stripe.com']);
  // Without resolvers a default-deny chain has :53 closed and the guest can
  // never resolve the host it was just granted.
  expect(payload.allowDns.length).toBeGreaterThan(0);
  expect(payload.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: PLACEHOLDER } }]);
  // The ROW keeps only what the tenant wrote.
  const written = JSON.parse(metaUpdate()!.sql.metadata.params[0]);
  expect(written.network.domains).toEqual(['api.openai.com']);
});

// The read-back's split: `owned` is the exact subset POST replaces, so a
// dashboard that hydrates from it and re-posts does not freeze the derived
// hostname (or the `<org-secret>` marker) into the tenant's own policy.
test('the response separates the tenant policy (`owned`) from the derived half (`managed`)', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.openai.com'] },
  });
  const body = await jsonOf(r);
  expect(body.owned.allow_out).toEqual(['api.openai.com']);
  expect(body.owned.rules).toEqual({});
  expect(body.managed.allow_out).toEqual(['api.stripe.com']);
  expect(body.managed.bindings).toBe(1);
  // In force: both. Writable: only `owned`.
  expect(body.allow_out).toEqual(['api.openai.com', 'api.stripe.com']);
  expect(JSON.stringify(body)).not.toContain(PLACEHOLDER);
});

test('the LEGACY /egress-policy surface is gated too (one write path, one gate)', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/egress-policy`, { mode: 'allow', cidrs: [] });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('policy_cannot_carry_secret');
  expect(enqueued).toEqual([]);
});

test('a policy that STILL carries the credential is applied, with the derived rule merged in', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.stripe.com', '9.9.9.9/32'] },
  });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const payload = enqueued[0].payload;
  expect(payload.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: PLACEHOLDER } }]);
  expect(payload.allow).toEqual(['9.9.9.9/32']);
  // The ROW gets the tenant's policy only — the derived rule is never stored.
  const written = JSON.parse(metaUpdate()!.sql.metadata.params[0]);
  expect(written.network.rules).toEqual([]);
});

test('a sandbox with NO bindings is completely unaffected, and pays no extra read', async () => {
  seedSandbox();
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: true });
  expect(r.status).toBe(200);
  expect(enqueued.length).toBe(1);
  // One bindings read, and the empty result short-circuits the secrets read —
  // the same cost effectivePolicy paid before the gate existed.
  expect(reads.filter((t) => t === getTableName(sandboxSecretBindings)).length).toBe(1);
  expect(reads.filter((t) => t === getTableName(orgSecrets)).length).toBe(0);
});

// ── 4. the placeholder never leaves through /network ────────────────────────

test('GET /:id/network reports the derived rule but REDACTS the placeholder', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('GET', `/${ID}/network`);
  expect(r.status).toBe(200);
  const raw = await r.text();
  // A `sandboxes:read` key can call this — including the sandbox:<id>-scoped key
  // injected into the guest, i.e. the one principal transform-only exists to
  // keep the credential away from.
  expect(raw).not.toContain('pt_secret_');
  const body = JSON.parse(raw);
  // Still honest about what is in force: the host and the header name stay.
  expect(body.rules['api.stripe.com'][0].transform.headers).toEqual({ authorization: '<org-secret>' });
  expect(body.proxy).toBe(true);
});

test('POST /:id/network answers with the applied policy, redacted the same way', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.stripe.com'] },
  });
  expect(r.status).toBe(200);
  const raw = await r.text();
  expect(raw).not.toContain('pt_secret_');
  expect(JSON.parse(raw).rules['api.stripe.com'][0].transform.headers.authorization).toBe('<org-secret>');
  // …while the HOST still gets the real token. Redaction is a read-path
  // projection, never a change to what is enforced.
  expect(enqueued[0].payload.rules[0].headers.authorization).toBe(PLACEHOLDER);
});

// ── 5. the pre-existing refusals still refuse ───────────────────────────────

test('a stopped sandbox is a 409 and a deleted one a 404, both before any push', async () => {
  seedSandbox({ state: 'stopped' });
  const stopped = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(stopped.status).toBe(409);
  expect((await jsonOf(stopped)).code).toBe('sandbox_not_running');

  selects = {}; enqueued = []; updates = [];
  seedSandbox({ deletedAt: new Date() });
  expect((await req('POST', `/${ID}/network`, { allow_internet_access: false })).status).toBe(404);
  expect(enqueued).toEqual([]);
  expect(metaUpdate()).toBeUndefined();
});

test('a v1 host gets the conservative approximation and the caller is told', async () => {
  seedSandbox();
  applyResult = { status: 'done', result: { v: 1 } };
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.stripe.com'] },
  });
  expect(r.status).toBe(200);
  expect((await jsonOf(r)).warning).toContain('has not been upgraded');
});
