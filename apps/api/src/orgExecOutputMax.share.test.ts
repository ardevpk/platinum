// An org's /exec output cap can never pass this control plane's large-reply
// budget (execReplyLimits.ts): a reply over it could never be admitted, so
// every such call would run and then answer 503. The admin PATCH refuses the
// cap, and a cap stored before a smaller budget is read as the budget. (An
// org's share of the budget grows to its own cap: execReplyBudget.ts orgShareFor.)
import { expect, test } from 'bun:test';

const MiB = 1024 * 1024;
process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES = String(200 * MiB);
const { __setConfigValueForTest, orgExecOutputMaxBytes, patchOrgOverride } = await import('./config');

test('the admin PATCH refuses a cap above the large-reply budget, before writing', async () => {
  for (const v of [201, 256]) {
    await expect(patchOrgOverride('org_x', { set: { execOutputMaxMiB: v } }, 'test')).rejects.toThrow('large-reply budget (200 MiB');
  }
});

test('a stored cap above the budget is read as the budget; one under it as it is', () => {
  __setConfigValueForTest('limits.org_overrides', { big: { execOutputMaxMiB: 256 }, fits: { execOutputMaxMiB: 150 } });
  expect(orgExecOutputMaxBytes('big')).toBe(200 * MiB);
  expect(orgExecOutputMaxBytes('fits')).toBe(150 * MiB);
  __setConfigValueForTest('limits.org_overrides', {});
});
