// billingGuard — now an ADVISORY boot log, not a refusal. The enforcement
// wiring the old guard waited for exists (billingGate.ts spend gates, trial
// grant, negative-balance reaper), so flipping flags.billing_enforced must NOT
// prevent boot in any configuration. These tests pin exactly that: the guard
// never throws, flag on or off, and needs no override env var.

import { test, expect } from 'bun:test';
import { guardBillingEnforcement } from './billingGuard';

const off = () => false;
const on  = () => true;

test('flag off → guard no-ops', () => {
  expect(() => guardBillingEnforcement(off)).not.toThrow();
});

test('flag on → guard logs but never throws (enforcement wiring exists)', () => {
  expect(() => guardBillingEnforcement(on)).not.toThrow();
});

test('flag on needs no override env var (the old escape hatch is obsolete)', () => {
  delete process.env.PT_BILLING_ENFORCEMENT_OVERRIDE;
  expect(() => guardBillingEnforcement(on)).not.toThrow();
});
