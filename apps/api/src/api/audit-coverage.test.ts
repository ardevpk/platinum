// Every mutating route must audit itself — enforced structurally.
//
// auditSafetyNet catches a handler that forgets, but only as a generic
// `unaudited_mutation` row: no action name, no resource id, no metadata. That
// is a tombstone, not an audit trail. Prod, 7 days to 2026-07-29:
//
//     /v1/templates/from-build/presign  POST   242
//     /v1/templates/from-build          POST   230
//     /v1/templates/from-spec           POST     8
//     /v1/templates/from-patch          POST     7
//     /v1/templates/tpl_…               DELETE  12
//
// 499 of ~700 unaudited mutations were templates.ts, which had twelve mutating
// routes and zero audit() calls. Every template build, patch and delete in
// production was recorded as "something mutated here" — you could not answer
// who deleted a template, or which org built what, from the audit log.
//
// So the net worked exactly as designed and nobody noticed for months, because
// nothing FAILS when a route skips auditing. This test is that failure. It
// parses the route files and asserts each mutating handler contains an audit
// call, so a new endpoint cannot repeat it.
//
// Pure source analysis — no DB, no server, runs in CI on every push.

import { test, expect } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = import.meta.dir;

/** Handlers that deliberately do not audit, each with the reason it is exempt.
 *  Adding a line here is a decision someone has to write down — which is the
 *  point. Keyed `file:method:path`. */
const EXEMPT: Record<string, string> = {
  // ── The host↔control-plane machine channel. Authenticated by host key, not by
  // a user, and called continuously: a heartbeat every 5s per host, a command
  // poll in a tight loop. One audit row each would be millions of rows a day and
  // would bury every human action in the log. These are covered by host_events.
  'hosts.ts:POST:/register': 'machine channel — host key, not a user actor',
  'hosts.ts:POST:/:id/heartbeat': 'machine channel — every 5s per host',
  'hosts.ts:POST:/:id/state': 'machine channel — host self-report',
  'hosts.ts:POST:/:id/commands/poll': 'machine channel — tight poll loop',
  'hosts.ts:POST:/:id/commands/ack': 'machine channel — per command',
  'hosts.ts:POST:/:id/commands/complete': 'machine channel — per command',
  'hosts.ts:POST:/:id/build-logs': 'machine channel — build log streaming',
  'hosts.ts:POST:/:id/vsock-cert': 'machine channel — per-VM cert issue',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/snap-refs': 'machine channel — snapshot bookkeeping',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/replica-arrived': 'machine channel — replication callback',

  // ── Per-operation data-plane I/O inside a sandbox. A busy box does thousands
  // of file ops; auditing each would bury the control-plane events. This is the
  // same boundary NET_SKIP draws in audit.ts — keep the two in agreement.
  'sandboxes.ts:PUT:/:id/files': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:DELETE:/:id/files': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/files/mkdir': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/files/replace': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/share/mkdir': 'data-plane share I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/share/put': 'data-plane share I/O — see NET_SKIP',
  'sandboxes.ts:DELETE:/:id/share/delete': 'data-plane share I/O — see NET_SKIP',
  
  // ── Unauthenticated public form: no AuthCtx to attribute, and org_id-NULL
  // rows from anonymous spam are worse than no rows (audit.ts agrees).
  'contact.ts:POST:/': 'unauthenticated public form — nothing to attribute',
};

/** The remaining gap, as it stood on 2026-07-29 — a RATCHET, not a licence.
 *
 *  These routes should audit and do not. Fixing all of them in one change would
 *  be a large untested diff across billing, cluster and auth, so the list is
 *  recorded instead: the test fails if anything NEW joins it, and fails again
 *  once an entry starts auditing until it is deleted from here. The list may
 *  only shrink.
 *
 *  Ordered by what it costs to be blind to it: money, then host state, then
 *  identity, then delivery config. */
const BASELINE = new Set<string>([
  // Money. "who enabled auto-topup / changed the default card" is unanswerable.
  'billing.ts:POST:/checkout',
  'billing.ts:POST:/auto-topup',
  'billing.ts:POST:/payment-methods/claim',
  'billing.ts:POST:/payment-methods/sync',
  'billing.ts:POST:/payment-methods/:id/default',
  'billing.ts:DELETE:/payment-methods/:id',
  // Fleet mutations — draining or deleting a host moves customer workloads.
  'cluster.ts:POST:/hosts/:id/state',
  'cluster.ts:POST:/hosts/:id/drain',
  'cluster.ts:POST:/hosts/:id/roll',
  'cluster.ts:PATCH:/hosts/:id/pricing',
  'cluster.ts:DELETE:/hosts/:id',
  'cluster.ts:POST:/hosts/bootstrap-tokens',
  'cluster.ts:DELETE:/hosts/bootstrap-tokens/:id',
  'cluster.ts:POST:/hosts/providers/scaleway/provision',
  'providers.ts:POST:/providers',
  'providers.ts:DELETE:/providers/:id',
  'providers.ts:POST:/providers/:id/provision-host',
  // Identity and membership.
  'auth.ts:PATCH:/profile',
  'auth.ts:POST:/orgs/switch',
  'auth.ts:POST:/orgs/members/invite',
  'auth.ts:POST:/orgs/invites/:id/decline',
  // Access: an SSH key grants shell into a customer box.
  'sandboxes.ts:POST:/:id/ssh-keys',
  // Where our events get delivered, and app lifecycle.
  'webhooks.ts:POST:/',
  'webhooks.ts:PATCH:/:id',
  'webhooks.ts:DELETE:/:id',
  'webhooks.ts:POST:/:id/test',
  'webhooks.ts:POST:/:id/deliveries/:dlvId/retry',
  'apps.ts:POST:/:id/start',
  'apps.ts:POST:/:id/stop',
  'apps.ts:POST:/:id/restart',
  'admin.ts:POST:/templates/:id/capture',
  'admin.ts:POST:/templates/:id/chunkify',
]);

/** Split a route file into (method, path, body) per mutating handler.
 *  Paren-matched from the route call itself, so it handles BOTH a block body
 *  (`async (c) => { … }`) and an expression body (`(c) => shareDispatch(c, …)`)
 *  — the share routes use the latter, and brace-matching alone walked past the
 *  end of the call into the next handler. String- and comment-aware, so a
 *  bracket inside a message or a regex literal cannot end a handler early. */
function handlers(src: string): Array<{ method: string; path: string; body: string }> {
  const out: Array<{ method: string; path: string; body: string }> = [];
  const re = /\.(post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = src.indexOf('(', m.index);
    let depth = 0, i = open, str: string | null = null, esc = false;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (str) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === str) str = null;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
      if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 1; if (i < 1) break; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { str = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) break;
    }
    out.push({ method: m[1].toUpperCase(), path: m[3], body: src.slice(open, i + 1) });
  }
  return out;
}

const FILES = readdirSync(DIR)
  .filter((f) => f.endsWith('.ts') && !f.includes('.test.') && !f.startsWith('_'))
  .sort();

test('the scan actually finds routes (guard against a parser that matches nothing)', () => {
  const total = FILES.reduce((n, f) => n + handlers(readFileSync(join(DIR, f), 'utf8')).length, 0);
  // A regex that silently stops matching would make every assertion below pass
  // vacuously — which is precisely how this gap survived in the first place.
  expect(total).toBeGreaterThan(40);
});

test('every mutating route audits itself', () => {
  const missing: string[] = [];
  for (const f of FILES) {
    for (const h of handlers(readFileSync(join(DIR, f), 'utf8'))) {
      const key = `${f}:${h.method}:${h.path}`;
      if (EXEMPT[key]) continue;
      if (/\baudit(Raw)?\s*\(/.test(h.body)) continue;
      if (BASELINE.has(key)) continue;   // known gap, tracked below
      missing.push(key);
    }
  }
  expect(missing).toEqual([]);
});

test('templates.ts specifically — the file that was 93% of the gap', () => {
  const hs = handlers(readFileSync(join(DIR, 'templates.ts'), 'utf8'));
  expect(hs.length).toBeGreaterThanOrEqual(12);
  for (const h of hs) {
    expect(/\baudit\s*\(c,\s*'template\./.test(h.body),
      `${h.method} ${h.path} must audit a template.* action`).toBe(true);
  }
});

test('the baseline only shrinks — a fixed route must be removed from it', () => {
  const stillMissing = new Set<string>();
  for (const f of FILES) {
    for (const h of handlers(readFileSync(join(DIR, f), 'utf8'))) {
      if (!/\baudit(Raw)?\s*\(/.test(h.body)) stillMissing.add(`${f}:${h.method}:${h.path}`);
    }
  }
  // Left in the baseline after it started auditing: delete the line, so the
  // list keeps measuring the real remaining gap instead of drifting into
  // decoration.
  expect([...BASELINE].filter((k) => !stillMissing.has(k))).toEqual([]);
});

test('no exemption is stale — every key still names a real route', () => {
  const live = new Set<string>();
  for (const f of FILES) {
    for (const h of handlers(readFileSync(join(DIR, f), 'utf8'))) live.add(`${f}:${h.method}:${h.path}`);
  }
  // An exemption that no longer matches anything is a silent hole waiting for a
  // route to be added back under the same path.
  expect(Object.keys(EXEMPT).filter((k) => !live.has(k))).toEqual([]);
  expect([...BASELINE].filter((k) => !live.has(k))).toEqual([]);
});

test('the private-repo token never reaches the audit log', () => {
  // from-git accepts `token` for private clones. It is not persisted on the
  // template row and is redacted from build logs on the host; the audit
  // metadata must not reintroduce it.
  const src = readFileSync(join(DIR, 'templates.ts'), 'utf8');
  for (const h of handlers(src)) {
    const call = h.body.match(/await audit\(c,[\s\S]*?\}\);/g) ?? [];
    for (const c of call) expect(c).not.toContain('body.token');
  }
});
