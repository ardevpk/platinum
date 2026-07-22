// The organization plugin's beforeCreate/beforeUpdate hooks must refuse a
// reserved `system` metadata key, so no user-driven org route can claim the
// admin identity that getAdminOrgId() reads (metadata.system='admin').
//
// The highest-risk line in this change is the destructure: better-auth passes
// `{ organization, user }`, and a `{ data }` destructure would be undefined and
// fail OPEN. Two things are pinned here: the hooks as this app configured them,
// and the parameter name in the INSTALLED better-auth source, so a library
// upgrade that renames it reds this test instead of silently opening the guard.

import { test, expect, mock, describe } from 'bun:test';
import { readFileSync } from 'node:fs';

// No Postgres: constructing the auth instance must not touch the DB.
mock.module('./db/client', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
  sql: {},
  url: '',
}));

const { auth } = await import('./auth/index');

const hooks = (auth.options.plugins as any[])
  .find((p) => p?.id === 'organization')?.options?.organizationHooks;

const user = { id: 'user_1', email: 'x@example.com' } as any;

describe('organizationHooks reject the reserved system metadata key', () => {
  test('the hooks are actually wired up', () => {
    expect(typeof hooks?.beforeCreateOrganization).toBe('function');
    expect(typeof hooks?.beforeUpdateOrganization).toBe('function');
  });

  test('create with metadata.system is a 400', async () => {
    let status: any = null, message = '';
    try {
      await hooks.beforeCreateOrganization({ organization: { name: 'evil', slug: 'evil', metadata: { system: 'admin' } }, user });
    } catch (e: any) { status = e.statusCode; message = e.body?.message ?? ''; }
    expect(status).toBe(400);
    expect(message).toContain('system');
  });

  test('create with metadata as a JSON STRING is a 400 too', async () => {
    // better-auth 1.6.11 types metadata as record | string.
    let status: any = null;
    try {
      await hooks.beforeCreateOrganization({ organization: { name: 'evil', metadata: '{"system":"admin"}' }, user });
    } catch (e: any) { status = e.statusCode; }
    expect(status).toBe(400);
  });

  test('update with metadata.system is a 400 (this is what proves the param name)', async () => {
    let status: any = null;
    try {
      await hooks.beforeUpdateOrganization({ organization: { metadata: { system: 'anything' } }, user, member: {} as any });
    } catch (e: any) { status = e.statusCode; }
    expect(status).toBe(400);
  });

  test('ordinary metadata and metadata-less payloads pass through', async () => {
    await hooks.beforeCreateOrganization({ organization: { name: 'acme', slug: 'acme', metadata: { plan: 'pro' } }, user });
    await hooks.beforeCreateOrganization({ organization: { name: 'acme', slug: 'acme' }, user });
    await hooks.beforeUpdateOrganization({ organization: { logo: 'https://example.com/l.png' }, user, member: {} as any });
    await hooks.beforeUpdateOrganization({ organization: { metadata: 'not json at all' }, user, member: {} as any });
  });

  test('the hooks return undefined — never { data }', async () => {
    // crud-org.mjs merges `{...ctx.body, ...response.data}` when a hook returns
    // data, re-adding userId / keepCurrentActiveOrganization that the route
    // deliberately stripped before the insert.
    expect(await hooks.beforeCreateOrganization({ organization: { name: 'acme' }, user })).toBeUndefined();
    expect(await hooks.beforeUpdateOrganization({ organization: { name: 'acme' }, user, member: {} as any })).toBeUndefined();
  });

  test('the installed better-auth still passes the payload as `organization`', () => {
    const src = readFileSync(
      new URL('../node_modules/better-auth/dist/plugins/organization/routes/crud-org.mjs', import.meta.url),
      'utf8',
    );
    for (const hook of ['beforeCreateOrganization', 'beforeUpdateOrganization']) {
      const at = src.indexOf(`organizationHooks.${hook}({`);
      expect(at).toBeGreaterThan(-1);
      expect(src.slice(at, at + 200)).toContain('organization:');
    }
  });
});
