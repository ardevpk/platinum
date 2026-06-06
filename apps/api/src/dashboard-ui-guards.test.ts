// Regression guard for the dashboard login form (2026-06-06). Like
// admin-ui-guards.test.ts, this is a source-level assertion over an untyped
// static UI file (dashboard.html is plain inline JS in <script type="module">,
// so tsc can't catch this) — it fails CI if the bug class is reintroduced.
// Run: `bun test src/dashboard-ui-guards.test.ts`.
//
// Regression: the login form's button called submitCreds('sign-in/email')
// (correct) but the Enter-key handlers on the email/password fields called
// submitCreds('login') — a path that does NOT exist in Better Auth. The result
// was POST /api/auth/login → empty-body 404, which the form rendered as the raw
// "HTTP 404" instead of a real error. It looked intermittent ("only the first
// time") because pressing Enter / autofill-submit hit the bad path while
// clicking the button hit the good one.
//
// Better Auth's email/password endpoints are sign-in/email and sign-up/email —
// there is no /api/auth/login or /api/auth/signup. This guard reads
// dashboard.html and asserts every submitCreds(...) ternary branch resolves to
// one of those valid endpoints, so the Enter and click paths can't drift apart
// again. apps/web has no test runner of its own, so the guard lives here
// alongside apiError.test.ts's server.ts source-guard.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const VALID_ENDPOINTS = new Set(['sign-in/email', 'sign-up/email']);

const dashboard = readFileSync(
  join(import.meta.dir, '..', '..', 'web', 'dashboard.html'),
  'utf8',
);

test('dashboard.html submitCreds() only targets valid Better Auth endpoints', () => {
  const calls = dashboard.match(/submitCreds\([^)]*\)/g) ?? [];
  // The form has at least the button + the two Enter-key handlers.
  expect(calls.length).toBeGreaterThanOrEqual(3);

  // Pull the string literals that appear as ternary branches (after ? or :)
  // or as the sole argument — i.e. the value actually passed to submitCreds,
  // NOT the `mode === 'signup'` condition operand.
  const endpoints = new Set<string>();
  for (const call of calls) {
    const arg = call.slice('submitCreds('.length, -1).trim();
    const branchLiterals = [...arg.matchAll(/[?:]\s*'([^']+)'/g)].map(m => m[1]);
    if (branchLiterals.length > 0) {
      branchLiterals.forEach(e => endpoints.add(e));
    } else {
      const sole = arg.match(/^'([^']+)'$/);
      if (sole) endpoints.add(sole[1]);
    }
  }

  expect(endpoints.size).toBeGreaterThan(0);
  for (const ep of endpoints) {
    expect(VALID_ENDPOINTS.has(ep), `submitCreds() targets '${ep}', not a Better Auth endpoint`).toBe(true);
  }
  // Both real endpoints must still be wired (sign-in + sign-up).
  expect(endpoints.has('sign-in/email')).toBe(true);
  expect(endpoints.has('sign-up/email')).toBe(true);
});
