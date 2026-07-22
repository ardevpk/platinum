// Structural guard for the admin-org resolver. The behavioural coverage lives
// in auth.adminorg.int.test.ts, which needs a real Postgres and skips without
// one; this file always runs, so the two properties that made the original bug
// exploitable can never come back unnoticed: an unordered select, and a lookup
// that keys off the user-writable `name` column alone.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./auth.ts', import.meta.url), 'utf8');
const resolver = src.slice(src.indexOf('let cachedAdminOrgId'), src.indexOf('const lastTouched'));

test('GUARD: the resolver never selects an admin org without an ORDER BY', () => {
  expect(resolver).toContain('orderBy(asc(');
  // Every .where(...) in the resolver's selects is followed by an ordering
  // before .limit(), except the by-id lookup for PT_ADMIN_ORG_ID (unique).
  const unordered = resolver.match(/\.where\((?!eq\(bauthOrganization\.id, pinned\))[^\n]*\)\s*\n?\s*\.limit\(/g);
  expect(unordered).toBeNull();
});

test('GUARD: the metadata tag is consulted before the legacy name', () => {
  const tag = resolver.indexOf(`->>'system' = 'admin'`);
  const byName = resolver.indexOf(`eq(t.name, 'admin')`);
  expect(tag).toBeGreaterThan(-1);
  expect(byName).toBeGreaterThan(-1);
  expect(resolver.indexOf('selectTaggedAdminOrg(db')).toBeLessThan(resolver.indexOf('selectLegacyAdminOrg(db'));
});

test('GUARD: PT_ADMIN_ORG_ID is honoured and fails loud', () => {
  expect(resolver).toContain('PT_ADMIN_ORG_ID');
  expect(resolver).toContain('throw new Error(`PT_ADMIN_ORG_ID=');
});

test('GUARD: the create path is serialized and tags the row it creates', () => {
  expect(resolver).toContain('pg_advisory_xact_lock');
  expect(resolver).toContain("metadata: { system: 'admin' }");
  // A session-scoped lock leaks behind the transaction pooler.
  expect(resolver).not.toContain('pg_advisory_lock(');
});

test('GUARD: the resolver never writes the tag outside the create path', () => {
  // No self-heal UPDATE: on a deployment where the hand migration was never
  // applied, tagging blind would freeze whichever row happened to win.
  expect(resolver).not.toContain('.update(');
});
