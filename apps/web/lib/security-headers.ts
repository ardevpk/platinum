/**
 * Security headers for the public site and the dashboard.
 *
 * The API and sandbox hosts get their headers from Caddy
 * (infra/caddy/Caddyfile), but everything served by Next — the marketing pages,
 * /docs, /dashboard, /cli-auth, /admin — had none: no CSP, no clickjacking
 * protection, no nosniff, no Referrer-Policy (pentest 2026-10-23).
 *
 * This module is pure so the policy is unit-testable without booting Next; the
 * app wires it into `headers()` in next.config.ts. Two rules the policy obeys:
 *
 * - No wildcard script host. `script-src` is `'self' 'unsafe-inline'` because
 *   the App Router streams inline bootstrap scripts; a nonce needs a middleware
 *   that rewrites every response, which this app does not have yet. Inline is
 *   the honest limitation, and unlisted HOSTS are still blocked.
 * - Frames stay allowed for our own pages and any https origin, because the
 *   dashboard embeds sandbox previews (`components/tabs/browser-tab.tsx`) whose
 *   host is per-sandbox and not known when the page is served.
 */

/** Directives shared by every page. Kept in one string so the test asserts it. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // The App Router's inline bootstrap. See the module comment.
  "script-src 'self' 'unsafe-inline'",
  // Tailwind/React inline styles, and the dashboard's style attributes.
  "style-src 'self' 'unsafe-inline'",
  // data: for inlined icons, blob: for the editor/PDF workers, https: for
  // avatars and sandbox assets proxied from other hosts.
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // Same-origin API calls go through the Next rewrites; direct calls to the
  // control plane and its websockets are allowed by host, not by wildcard.
  "connect-src 'self' https://platinum.dev https://*.platinum.dev wss://*.platinum.dev http://localhost:3000 ws://localhost:3000",
  // Sandbox previews are iframed from https, and their host is per-sandbox.
  "frame-src 'self' https:",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "manifest-src 'self'",
  "worker-src 'self' blob:",
  'upgrade-insecure-requests',
].join('; ');

/**
 * The header list `next.config.ts` returns for every path.
 *
 * `X-Frame-Options` repeats `frame-ancestors` for browsers that only implement
 * the older header; `frame-ancestors` wins where both exist.
 */
export const SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'Content-Security-Policy', value: CONTENT_SECURITY_POLICY },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Nothing on this site needs the camera, the microphone or the location.
  // `display-capture` is left alone because the dashboard records sandbox
  // screens; `payment` because Stripe's checkout is a top-level redirect today
  // and may become an embedded element later.
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  // Isolates the browsing context against cross-window attacks (Spectre-style
  // leaks, window.opener abuse) while still letting OAuth/checkout popups work.
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
];
