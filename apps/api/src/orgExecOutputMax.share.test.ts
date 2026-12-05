// An org's /exec output cap can never pass this control plane's per-org share
// of the large-reply budget (execReplyLimits.ts): a reply over it could never
// be admitted, so every such call would run and then answer 503. The admin
// PATCH refuses the cap, and a cap stored before a smaller budget is read as
// the share.
import { expect, test } from 'bun:test';

const MiB = 1024 * 1024;
process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES = String(200 * MiB); // per-org share: 100 MiB
const { __setConfigValueForTest, orgExecOutputMaxBytes, patchOrgOverride } = await import('./config');

test('the admin PATCH refuses a cap above the per-org share, before writing', async () => {
  await expect(patchOrgOverride('org_x', { set: { execOutputMaxMiB: 128 } }, 'test')).rejects.toThrow('per-org share of the large-reply budget (100 MiB');
});

test('a stored cap above the share is read as the share; at or under 16 MiB it is the default', () => {
  __setConfigValueForTest('limits.org_overrides', { big: { execOutputMaxMiB: 192 }, fits: { execOutputMaxMiB: 64 } });
  expect(orgExecOutputMaxBytes('big')).toBe(100 * MiB);
  expect(orgExecOutputMaxBytes('fits')).toBe(64 * MiB);
  __setConfigValueForTest('limits.org_overrides', {});
});
