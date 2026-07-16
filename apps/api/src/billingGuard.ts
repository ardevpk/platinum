// Startup advisory for prepaid-credit enforcement.
//
// History: this used to REFUSE to boot with flags.billing_enforced=true,
// because the flag once debited balances with no spend gate anywhere —
// flipping it meant unbounded negative balances and 402'd signups. That
// wiring now exists:
//   - spend gate on create/start/resume/clone/fork (billingGate.ts)
//   - trial-credit grant on signup (credits.ts grantTrialCredits)
//   - negative-balance reaper with grace (reconciler.ts reapNegativeBalances)
//   - negative_since clock maintained by every balance write (credits.ts)
// so the flag is safe to flip and the hard refusal is gone.
//
// What remains: a loud boot log of the enforcement posture, plus a warning for
// the one config combo that still hurts silently — enforcement on with NO
// trial credit (every new signup 402s on their first spawn until they pay).
// Runs after loadConfig() so the cache reflects the live DB row.

import { cfgBool, cfgNumber, cfgJson, K } from './config';

// Kept for import compatibility with older callers/tests. No longer thrown.
export class BillingEnforcementNotWiredError extends Error {
  constructor(msg: string) { super(msg); this.name = 'BillingEnforcementNotWiredError'; }
}

// Flag lookup stays DI'd (see original) so tests can drive the guard without
// mocking the config module.
export function guardBillingEnforcement(
  getFlag: () => boolean = () => cfgBool(K.BILLING_ENFORCED),
): void {
  if (!getFlag()) return;
  const trial = cfgNumber(K.TRIAL_CREDIT_USD);
  const allow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  const scope = Array.isArray(allow) && allow.length > 0 ? `${allow.length} allowlisted org(s)` : 'ALL orgs';
  console.log(
    `[billing] enforcement ON — scope: ${scope}, trial: $${trial}, ` +
    `grace: ${cfgNumber(K.NEGATIVE_GRACE_MINUTES)}min (gate + debit + reaper active)`,
  );
  if (!(trial > 0)) {
    console.warn(
      '[billing] WARNING: flags.billing_enforced=true with billing.trial_credit_usd=0 — ' +
      'every new signup will 402 on their first sandbox until they buy credits.',
    );
  }
}
