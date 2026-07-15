// Startup safety for prepaid-credit enforcement.
//
// `flags.billing_enforced=true` means: every 60s sampler cycle DEBITS org
// credit balances, and POST /v1/sandboxes MUST refuse spawns for orgs at $0.
// The debit half is wired (billing.ts:debitCredits → useCredits); the refuse
// half is NOT: the create-gate at apps/api/src/api/sandboxes.ts:831-851 is
// currently commented out as a deliberate product decision (billing off during
// early access), and /start /clone /fork have never been gated. Flipping the
// flag without those hooks would silently allow unbounded negative balances
// AND 402 every new signup on their first spawn (no trial-credit grant path
// exists either).
//
// This guard refuses to boot with the flag on until the enablement work lands.
// It runs after loadConfig() so the in-memory cache reflects the live DB row.

import { cfgBool, K } from './config';

export class BillingEnforcementNotWiredError extends Error {
  constructor(msg: string) { super(msg); this.name = 'BillingEnforcementNotWiredError'; }
}

// Flag lookup is DI'd so tests can drive the guard without mocking the whole
// config module (mocking config leaks across bun's process-global mock table
// and breaks unrelated suites).
export function guardBillingEnforcement(
  getFlag: () => boolean = () => cfgBool(K.BILLING_ENFORCED),
): void {
  if (!getFlag()) return;
  const msg = [
    'flags.billing_enforced=true, but the enforcement code path is not fully wired:',
    '  - create-gate at apps/api/src/api/sandboxes.ts:831-851 is commented out',
    '  - /start /clone /fork are not gated (all bypass any balance check)',
    '  - no trial-credit grant on signup (every new org would 402 on first spawn)',
    '  - useCredits allows balances to go arbitrarily negative',
    'Flipping the flag with these missing = unbounded negative balances + broken signup.',
    'Enable in a dedicated PR that lands (a) the gate uncomment + all spawn paths,',
    '(b) internal-org bypass, (c) trial-credit grant, (d) a rollout-mode flag or allowlist.',
    'To proceed anyway (development only): set PT_BILLING_ENFORCEMENT_OVERRIDE=i-know-what-im-doing.',
  ].join('\n');
  if (process.env.PT_BILLING_ENFORCEMENT_OVERRIDE === 'i-know-what-im-doing') {
    console.warn(`[billing] ${msg}\n[billing] OVERRIDE set — continuing despite unsafe config.`);
    return;
  }
  throw new BillingEnforcementNotWiredError(msg);
}
