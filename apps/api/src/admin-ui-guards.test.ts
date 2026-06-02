// Regression guards for two admin-panel footguns that broke prod twice
// (2026-06-02). These are source-level assertions — the panels are @ts-nocheck
// htm files that tsc can't catch — so this test fails CI if either class of
// bug is reintroduced. Run: `bun test src/admin-ui-guards.test.ts`.
//
//   Class 1 — flood: useFetch(path, token, 0) → useInterval did
//     setInterval(fn, 0) with no guard → hammered the API until the browser
//     hit ERR_INSUFFICIENT_RESOURCES. The primitive must reject non-positive ms.
//   Class 2 — wrong fetch: web-next has no `API` const and uses cookie auth, so
//     `fetch(API + ...)` + Bearer threw "API is not defined". All admin
//     mutations must go through apiFetch/apiJSON (relative + credentials).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WEB_NEXT_ADMIN = join(import.meta.dir, '../../web-next/app/admin/admin-app.tsx');
const LEGACY_ADMIN   = join(import.meta.dir, '../../web/admin.html');

const webNext = readFileSync(WEB_NEXT_ADMIN, 'utf8');
const legacy  = readFileSync(LEGACY_ADMIN, 'utf8');

// Class 1: useInterval in BOTH panels must guard a non-positive/non-finite ms.
test('useInterval guards against ms<=0 (no setInterval flood)', () => {
  for (const [name, src] of [['web-next', webNext], ['legacy', legacy]] as const) {
    expect(src.indexOf('const useInterval'), `${name}: useInterval not found`).toBeGreaterThan(-1);
    // `Number.isFinite(ms)` only appears in the useInterval ms-guard, so its
    // presence proves the guard exists (window-independent).
    expect(src.includes('Number.isFinite(ms)'), `${name}: useInterval must guard ms (Number.isFinite(ms) && ms>0) or it floods`).toBe(true);
  }
});

// Class 2: the live web-next panel must never use the non-existent `API` const
// or Bearer headers — all calls go through apiFetch (relative + cookie auth).
test('web-next admin uses no `fetch(API + ...)` and no Bearer auth', () => {
  expect(/fetch\(\s*API\s*\+/.test(webNext), 'web-next: `fetch(API + ...)` — API is not defined here; use apiFetch').toBe(false);
  expect(/['"]Bearer ['"]\s*\+/.test(webNext), "web-next: Bearer auth — this panel uses cookie auth via apiFetch").toBe(false);
});
