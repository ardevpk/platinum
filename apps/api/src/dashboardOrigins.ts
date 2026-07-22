// Dashboard CORS allowlist, in its own module so BOTH the Hono CORS middleware
// and the pre-auth gate (which answers before Hono ever runs) can read the same
// list. A 429 returned without these headers is an opaque "failed to fetch" in
// the browser, i.e. the dashboard looks dead during exactly the incident the
// gate exists to survive.
//
// EXPLICIT allowlist via PT_DASHBOARD_ORIGINS — never trust the cookie domain
// alone, because *.sbx.<your-domain> is a sandbox preview URL serving untrusted
// user code. Origins are matched verbatim (scheme + host + optional :port).
export const DASHBOARD_ORIGINS = (process.env.PT_DASHBOARD_ORIGINS ?? '')
  .split(',').map((s) => s.trim()).filter(Boolean);

export function isDashboardOrigin(origin: string): boolean {
  if (!DASHBOARD_ORIGINS.length) return false;
  return DASHBOARD_ORIGINS.includes(origin);
}
