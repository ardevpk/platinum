// Per-org host-capacity caps guard (template + active-sandbox count, 2026-07).
//
// A single dev org once accumulated ~400 templates + thousands of sandboxes and
// filled a prod host to 100% disk (ENOSPC). The fix is a per-org cap on BOTH the
// template count and the active-sandbox count, resolved from the SAME app_config
// tier system as every other org limit (default → tier → explicit override), so
// an operator can raise ONE org's cap via /internal/admin/config WITHOUT a deploy
// while a sane default still prevents any normal org from exhausting a host.
//
// Enforcement lives in the create paths (asserted by comment, not re-run here):
//   - templates.ts pickBuildHost(): used >= orgLimits(org).templates  → 429
//     org_template_quota_exceeded (covers every non-admin /from-* build path).
//   - sandboxes.ts create tx:      count >= orgLimits(org).sandboxes   → 429
//     (counts only live-VM states, inside a per-org advisory lock; race-free).
//
// This test drives the REAL resolver to lock in the numbers those gates read, so
// a future refactor of the tier map can't silently drop or invert a cap. Same
// stubbed-db harness as retention.clamp.test.ts. No Postgres.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { orgLimits, loadConfig } = await import('./config');

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

const ORG = 'org_caps_test';

beforeAll(async () => { await seed([]); });

test('DEFAULT caps prevent a normal org from filling a host', async () => {
  await seed([]);
  const { templates, sandboxes } = orgLimits(ORG);
  // The incident org had ~400 templates; the default must be far below that so a
  // normal org is stopped long before it can over-provision host disk.
  expect(templates).toBe(10);
  expect(templates).toBeLessThan(400);
  expect(sandboxes).toBe(25);
});

test('a named tier raises BOTH caps (enterprise 500/500)', async () => {
  // Default tier map ships free/pro/enterprise; assign the org to a tier and the
  // resolver adopts the tier bundle — no explicit numbers, no deploy.
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise' } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(500);
  expect(lim.sandboxes).toBe(500);
  expect(lim.inflight).toBe(50);
});

test('pro tier sits between free and enterprise', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(50);
  expect(lim.sandboxes).toBe(100);
});

test('an explicit per-org number OVERRIDES its tier (operator raise, no deploy)', async () => {
  // The exact shape an operator PUTs to raise ONE org: tier for the base bundle
  // plus an explicit field to bump a single cap. Explicit wins over the tier.
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro', templates: 300 } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(300);   // explicit override
  expect(lim.sandboxes).toBe(100);   // still from the pro tier
});

test('a bare explicit number (no tier) works and is per-field independent', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { templates: 40, sandboxes: 60 } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(40);
  expect(lim.sandboxes).toBe(60);
});

test('an absent org falls back to the safe defaults', async () => {
  await seed([{ key: 'limits.org_overrides', value: { some_other_org: { tier: 'enterprise' } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(10);
  expect(lim.sandboxes).toBe(25);
});

test('a malformed override map never removes a cap (fails safe to defaults)', async () => {
  // Garbage in app_config must not disable the guard — the resolver swallows it.
  await seed([{ key: 'limits.org_overrides', value: 'not-an-object' as any }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(10);
  expect(lim.sandboxes).toBe(25);
  // A negative/zero explicit override is ignored → default, never "unlimited".
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { templates: 0, sandboxes: -5 } } }]);
  const lim2 = orgLimits(ORG);
  expect(lim2.templates).toBe(10);
  expect(lim2.sandboxes).toBe(25);
});
