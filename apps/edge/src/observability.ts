// Error tracking for the edge proxy.
//
// Same shape as the control-plane layer (see apps/api/src/observability.ts),
// trimmed to what the edge needs: it has no per-request tenant context and no
// graceful-shutdown drain, so this is init + capture + flush against the
// process-level backstops only.
//
// Deliberately NOT wired into the 502 upstream-error path: those are the edge
// dialing sandboxes that are booting, paused, or reaped — expected churn, not
// bugs. We capture only what reaches the unhandledRejection/uncaughtException
// backstops, i.e. a genuine defect in the proxy itself.
//
// Errors-only (no tracing) so there's zero cost on the hot proxy path, and a
// no-op until PT_SENTRY_DSN is set. Shares the DSN with the control plane and
// host-agent; the `service` tag distinguishes them.

import * as Sentry from '@sentry/bun';

let enabled = false;

const NOISE = [
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'AbortError',
  'The operation was aborted', 'socket hang up',
];

export function initObservability(): void {
  const dsn = process.env.PT_SENTRY_DSN;
  const env = process.env.PT_SENTRY_ENV || process.env.PT_ENV || process.env.NODE_ENV || 'dev';
  const release = process.env.PT_SOURCE_VERSION || 'dev';
  if (!dsn) {
    console.log('[observability] disabled (PT_SENTRY_DSN not set)');
    return;
  }
  Sentry.init({
    dsn,
    environment: env,
    release: `edge-proxy@${release}`,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    ignoreErrors: NOISE,
    // Defensive: the edge only captures process-level errors (no request is
    // attached today), but scrub request secrets in case that ever changes.
    beforeSend(event) {
      if (event.request) {
        const h = event.request.headers as Record<string, string> | undefined;
        if (h) for (const k of ['authorization', 'cookie', 'x-api-key', 'x-platinum-token']) if (h[k]) h[k] = '[redacted]';
        if (event.request.cookies) event.request.cookies = '[redacted]' as any;
        if (event.request.data != null) event.request.data = '[redacted]' as any;
      }
      return event;
    },
  });
  Sentry.setTag('service', 'edge-proxy');
  enabled = true;
  console.log(`[observability] error tracking on (env=${env}, release=edge-proxy@${release})`);
}

export function captureException(error: unknown, context?: Record<string, unknown>): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    if (context) for (const [k, v] of Object.entries(context)) scope.setExtra(k, v);
    Sentry.captureException(error);
  });
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled) return;
  try { await Sentry.flush(timeoutMs); } catch { /* never block shutdown */ }
}
