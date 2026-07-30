// T7 — the org-secrets toolset.
//
// Three properties are pinned here because they are the product, not the
// plumbing:
//   1. no secrets tool can print a value, even when the server hands one back
//      (the SDK projection is inherited, not reimplemented — this asserts it),
//   2. the value-taking operations (create/rotate) and the disclosure-shaped one
//      (update) are NOT REGISTERED, so a plaintext credential can never arrive
//      as a tool argument, and
//   3. an unbind whose `warning` is set is reported as a broken datapath, not as
//      a clean success.
// Driven through the real MCP protocol via connectServer/callTool.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

// A response body a correct control plane never sends. If any of it reaches a
// tool result, a real credential would have too.
const LEAK = 'sk_live_LEAKED_VALUE';
const POISON = {
  value: LEAK, secret_value: LEAK, plaintext: LEAK,
  placeholder: 'pt_secret_0123456789ABCDEFGHJKMNPQRS',
  value_enc: { v: 2, kid: 'k1', n: 'nonce', c: LEAK },
};
const SEC_ID = 'sec_01JQXY7Z8Q0000000000000000';
const SECRET = {
  id: SEC_ID, name: 'stripe', description: 'billing', current_gen: 3,
  allow: ['api.stripe.com'], headers: ['authorization'], on_echo: 'block',
  created_at: '2026-07-29T00:00:00.000Z', created_by: null, last_used_at: null,
};
const A = 'sbx_A';
const B = 'sbx_B';
const bindingOn = (sandboxId: string, id: string) => ({
  id, sandbox_id: sandboxId, secret_id: SEC_ID, env_name: 'STRIPE',
  created_at: '2026-07-29T00:00:00.000Z', revoked_at: null,
});
const BIND_A = bindingOn(A, 'sb_01JQXY7Z8Q00000000000000AA');
const BIND_B = bindingOn(B, 'sb_01JQXY7Z8Q00000000000000BB');

const WARNING = 'the credential is revoked, but the host did not accept the updated egress policy — '
  + 'requests from this sandbox to that hostname will fail closed until the policy is re-applied';

const listRoute: Route = {
  method: 'GET', path: '/v1/secrets',
  respond: () => ({ json: { items: [{ ...SECRET, ...POISON }], total: 7, cursor: 'sec_NEXT' } }),
};
const getRoute: Route = {
  method: 'GET', path: `/v1/secrets/${SEC_ID}`,
  respond: () => ({ json: { ...SECRET, ...POISON, bindings: [{ ...BIND_A, ...POISON }, { ...BIND_B, ...POISON }] } }),
};

const all = (f: typeof fetch, extra = {}) => connectServer(pt(f), { permissions: ALL_PERMISSIONS, ...extra });

describe('T7 secrets toolset', () => {
  it('T7.1 registers exactly the five safe tools — create/rotate/update are ABSENT', async () => {
    const m = routeMock([]);
    const { client, close } = await all(m.fetch);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ['secret_list', 'secret_get', 'secret_bind', 'secret_unbind', 'secret_delete']) {
      expect(names, `${t} registered`).toContain(t);
    }
    // The whole point: a plaintext value can never arrive as a tool argument,
    // and widening an allowlist is disclosure the server gates behind an extra
    // scope. Neither belongs to an agent.
    for (const t of ['secret_create', 'secret_rotate', 'secret_update']) {
      expect(names, `${t} must NOT be registered`).not.toContain(t);
    }
    await close();
  });

  it('T7.2 no secrets tool declares a "value"-shaped input anywhere in its schema', async () => {
    const m = routeMock([]);
    const { client, close } = await all(m.fetch);
    const offenders: string[] = [];
    for (const t of (await client.listTools()).tools) {
      if (!t.name.startsWith('secret_')) continue;
      const props = Object.keys((t.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {});
      for (const p of props) {
        if (/^(value|val|secret[-_]?value|plaintext|password|token)$/i.test(p)) offenders.push(`${t.name}.${p}`);
      }
    }
    expect(offenders).toEqual([]);
    await close();
  });

  it('T7.3 secret_list surfaces metadata + total/cursor and strips a poisoned response', async () => {
    const m = routeMock([listRoute]);
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_list', {});
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('stripe');
    expect(res.text).toContain('api.stripe.com');
    expect(res.text).toContain('sec_NEXT');                 // paging is signposted
    expect(res.structuredContent!.total).toBe(7);           // org total, not the page
    expect(res.structuredContent!.cursor).toBe('sec_NEXT');
    const all_ = res.text + JSON.stringify(res.structuredContent);
    expect(all_).not.toContain(LEAK);
    expect(all_).not.toContain('pt_secret_');
    expect(all_).not.toContain('value_enc');
    await close();
  });

  it('T7.4 secret_get returns bindings (binding_id/sandbox/env) and strips a poisoned response', async () => {
    const m = routeMock([getRoute]);
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_get', { secret_id: SEC_ID });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain(BIND_A.id);
    expect(res.structuredContent!.bindings_total).toBe(2);
    const all_ = res.text + JSON.stringify(res.structuredContent);
    expect(all_).not.toContain(LEAK);
    expect(all_).not.toContain('pt_secret_');
    expect(all_).not.toContain('value_enc');
    await close();
  });

  it('T7.5 secret_bind posts the binding and says the guest holds nothing', async () => {
    const m = routeMock([
      { method: 'POST', path: '/v1/secrets/bindings', respond: () => ({ status: 201, json: { ...BIND_A, ...POISON } }) },
    ]);
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_bind', { sandbox_id: A, secret: 'stripe', env_name: 'STRIPE' });
    expect(res.isError).toBeFalsy();
    expect(m.calls[0].body).toEqual({ sandbox_id: A, secret: 'stripe', env_name: 'STRIPE' });
    expect(res.structuredContent!.binding_id).toBe(BIND_A.id);
    expect(res.text).toContain('holds nothing');
    expect(res.text + JSON.stringify(res.structuredContent)).not.toContain(LEAK);
    await close();
  });

  it('T7.6 secret_bind rejects a lowercase env_name at the schema, before any call', async () => {
    const m = routeMock([]); // any SDK call would throw "no route"
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_bind', { sandbox_id: A, secret: 'stripe', env_name: 'stripe' });
    expect(res.isError).toBe(true);
    expect(m.calls.length).toBe(0);
    await close();
  });

  it('T7.7 secret_unbind with a `warning` LEADS with it and reports it structurally', async () => {
    const m = routeMock([
      { method: 'DELETE', path: `/v1/secrets/bindings/${BIND_A.id}`,
        respond: () => ({ json: { ...BIND_A, ...POISON, revoked_at: '2026-07-30T00:00:00.000Z', warning: WARNING } }) },
    ]);
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_unbind', { binding_id: BIND_A.id });
    expect(res.isError).toBeFalsy();                   // the revoke DID land
    expect(res.text.split('\n')[0]).toContain('WARNING');  // ...and it is the first thing said
    expect(res.text).toContain('failing closed');
    expect(res.structuredContent!.warning).toContain('fail closed');
    expect(res.structuredContent!.revoked).toBe(true);
    expect(res.text + JSON.stringify(res.structuredContent)).not.toContain(LEAK);
    await close();
  });

  it('T7.8 a clean secret_unbind reports warning:null and no alarm text', async () => {
    const m = routeMock([
      { method: 'DELETE', path: `/v1/secrets/bindings/${BIND_A.id}`,
        respond: () => ({ json: { ...BIND_A, revoked_at: '2026-07-30T00:00:00.000Z' } }) },
    ]);
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_unbind', { binding_id: BIND_A.id });
    expect(res.isError).toBeFalsy();
    expect(res.text).not.toContain('WARNING');
    expect(res.structuredContent!.warning).toBe(null);
    await close();
  });

  it('T7.9 secret_delete reports the erase; a 404 is idempotent success', async () => {
    const m = routeMock([
      { method: 'DELETE', path: `/v1/secrets/${SEC_ID}`, respond: ({ hit }) =>
        hit === 0
          ? { json: { id: SEC_ID, name: 'stripe', deleted: true, value_erased: true, ...POISON } }
          : { status: 404, json: { error: 'secret not found', code: 'not_found' } } },
    ]);
    const { client, close } = await all(m.fetch);
    const first = await callTool(client, 'secret_delete', { secret_id: SEC_ID });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent!.value_erased).toBe(true);
    expect(first.text + JSON.stringify(first.structuredContent)).not.toContain(LEAK);

    const again = await callTool(client, 'secret_delete', { secret_id: SEC_ID });
    expect(again.isError).toBeFalsy();
    expect(again.text).toContain('already gone');
    expect(again.structuredContent!.deleted).toBe(true);
    await close();
  });

  it('T7.10 confined: secret_get hides other sandboxes bindings, secret_delete is unregistered', async () => {
    const m = routeMock([getRoute]);
    const { client, close } = await all(m.fetch, { confinedSandboxId: A });
    const res = await callTool(client, 'secret_get', { secret_id: SEC_ID });
    expect(res.isError).toBeFalsy();
    const rows = res.structuredContent!.bindings as Array<{ sandbox_id: string }>;
    expect(rows.length).toBe(1);
    expect(rows[0].sandbox_id).toBe(A);
    expect(res.text).not.toContain(BIND_B.id);   // no discovering a foreign binding to revoke
    expect(res.text).toContain('bindings for other sandboxes are hidden');

    const del = await callTool(client, 'secret_delete', { secret_id: SEC_ID });
    expect(del.isError).toBe(true);
    expect(del.text).toMatch(/not found/i);      // revokes org-wide → not registered under confinement
    await close();
  });

  it('T7.11 a 403 (missing secrets scope) comes back prescriptive, not as a crash', async () => {
    const m = routeMock([
      { method: 'GET', path: '/v1/secrets', respond: () => ({ status: 403, json: { error: 'secrets:read required', code: 'forbidden' } }) },
    ]);
    const { client, close } = await all(m.fetch);
    const res = await callTool(client, 'secret_list', {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Forbidden (403)');
    expect(res.text).toContain('scope');
    await close();
  });
});
