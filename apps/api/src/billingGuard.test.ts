// billingGuard — refuses to boot when flags.billing_enforced=true while the
// create-gate + trial-credit path aren't wired. Ensures a well-meaning admin
// can't flip a single DB row and silently allow unbounded negative balances.
//
// The guard takes a flag getter so we can test without mocking ./config —
// mocking widely-imported modules leaks across bun's process-global mock table
// and breaks unrelated suites.

import { test, expect, beforeEach } from 'bun:test';
import { guardBillingEnforcement, BillingEnforcementNotWiredError } from './billingGuard';

const off = () => false;
const on  = () => true;

beforeEach(() => {
  delete process.env.PT_BILLING_ENFORCEMENT_OVERRIDE;
});

test('flag off → guard no-ops', () => {
  expect(() => guardBillingEnforcement(off)).not.toThrow();
});

test('flag on → guard throws BillingEnforcementNotWiredError', () => {
  expect(() => guardBillingEnforcement(on)).toThrow(BillingEnforcementNotWiredError);
});

test('flag on + override env var → guard warns but does not throw', () => {
  process.env.PT_BILLING_ENFORCEMENT_OVERRIDE = 'i-know-what-im-doing';
  expect(() => guardBillingEnforcement(on)).not.toThrow();
});

test('flag on + wrong override value → still throws', () => {
  process.env.PT_BILLING_ENFORCEMENT_OVERRIDE = 'yes';
  expect(() => guardBillingEnforcement(on)).toThrow(BillingEnforcementNotWiredError);
});

test('error message names the specific unblockers so operators know what to fix', () => {
  try {
    guardBillingEnforcement(on);
    expect.unreachable();
  } catch (e: any) {
    expect(e.message).toContain('sandboxes.ts:831-851');
    expect(e.message).toContain('/start');
    expect(e.message).toContain('trial-credit');
  }
});
