// The Hono app every browser vendor mounts: the vendor's credential header, one Platinum
// authentication, one charge against the org's write budget per mutating call, the per-caller
// BrowserBackend on the context, and every error in the vendor's own envelope.
//
// A vendor's routes call c.get('backend') and throw BrowserCompatError; a path the vendor serves
// that this layer does not answers 501 in the vendor's envelope (with x-should-retry: false, so a
// Stainless SDK raises it at once instead of retrying a 5xx), never a false success.

import { Hono } from 'hono';
import { JsonBodyTooLargeError, readTextCapped } from '../../../jsonBodyCap';
import { BrowserCompatError, NativeFieldUnsupported, reasonPhrase } from './errors';
import type { AuthCtx, BrowserBackend } from './types';

export type VendorSpec = {
  /** The path segment and flag name: /compat/<vendor>. */
  vendor: string;
  /** How the vendor names itself in messages. */
  label: string;
  /** Lower-case header names its SDK sends the API key in, in order; `Authorization: Bearer`
   *  is accepted after them, so a caller that sets the "wrong" one still authenticates. */
  tokenHeaders: string[];
  /** The vendor's error body for an error. */
  envelope: (e: BrowserCompatError) => unknown;
  /** The status the vendor answers an error with, when it is not the error's own (Browser Use
   *  answers a request it cannot take with FastAPI's 422, not 400). */
  status?: (e: BrowserCompatError) => number;
};

export type VendorDeps = {
  /** The Platinum identity for a raw key (compat/core/auth.ts authenticateCompatToken), or null.
   *  A throw (auth lane overloaded, database down) answers 503, never 401. */
  authenticate: (req: Request, token: string) => Promise<AuthCtx | null>;
  /** The backend that acts for this caller (native.ts nativeBackend in production). */
  backend: (auth: AuthCtx, token: string, req: Request) => BrowserBackend;
  /** One charge per mutating vendor call against the org's write budget (writeLimit.ts): the
   *  in-process native calls are exempt, as the volume S3 API's are. Returns the seconds to wait
   *  when refused, else null. */
  chargeWrite?: (auth: AuthCtx, method: string) => number | null;
  /** Keeps the vendor connection open through a long call (create, release): returns the restore. */
  hold?: (c: any) => (failed: boolean) => void;
};

export type VendorVars = { auth: AuthCtx; backend: BrowserBackend; token: string };
export type VendorApp = Hono<{ Variables: VendorVars }>;

export function vendorToken(req: Request, headers: string[]): string | undefined {
  for (const h of headers) {
    const v = req.headers.get(h)?.trim();
    if (v) return v;
  }
  const a = req.headers.get('authorization')?.trim();
  return a?.startsWith('Bearer ') ? a.substring(7).trim() || undefined : undefined;
}

export function respondError(c: any, spec: VendorSpec, e: BrowserCompatError): Response {
  const headers: Record<string, string> = {};
  if (e.retryAfterS) headers['retry-after'] = String(Math.ceil(e.retryAfterS));
  // A 501 is final: a Stainless SDK retries every 5xx unless told not to.
  if (e.status === 501) headers['x-should-retry'] = 'false';
  return c.json(spec.envelope(e), (spec.status?.(e) ?? e.status) as any, headers);
}

/** The app with auth, backend and error handling in place; the vendor adds its routes, then
 *  calls finish() so every other path answers 501. */
export function vendorApp(spec: VendorSpec, deps: VendorDeps): { app: VendorApp; finish: () => VendorApp } {
  const app: VendorApp = new Hono<{ Variables: VendorVars }>();

  app.onError((err, c) => {
    if (err instanceof BrowserCompatError) return respondError(c, spec, err);
    if (err instanceof NativeFieldUnsupported) {
      // A vendor router names its own field before this; reaching here is a field it forgot.
      return respondError(c, spec, new BrowserCompatError(400, `not supported by this Platinum deployment yet: ${err.fields.join(', ')}`, { code: 'unsupported_parameter' }));
    }
    console.warn(`[compat-${spec.vendor}] ${c.req.method} ${new URL(c.req.url).pathname}: ${(err as Error)?.stack ?? err}`);
    return respondError(c, spec, new BrowserCompatError(500, 'internal error', { code: 'internal_error' }));
  });

  app.use('*', async (c, next) => {
    const token = vendorToken(c.req.raw, spec.tokenHeaders);
    const header = spec.tokenHeaders[0] ?? 'authorization';
    if (!token) {
      return respondError(c, spec, new BrowserCompatError(401, `missing API key: send your Platinum API key (pt_live_…) in the ${header} header, as the ${spec.label} SDK does`, { code: 'unauthorized' }));
    }
    let auth: AuthCtx | null;
    try { auth = await deps.authenticate(c.req.raw, token); }
    catch {
      return respondError(c, spec, new BrowserCompatError(503, 'the API key could not be checked right now; retry shortly', { code: 'auth_unavailable', retryAfterS: 2 }));
    }
    if (!auth) return respondError(c, spec, new BrowserCompatError(401, 'invalid API key: use a Platinum API key (pt_live_…)', { code: 'unauthorized' }));
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && deps.chargeWrite) {
      const wait = deps.chargeWrite(auth, c.req.method);
      if (wait !== null) return respondError(c, spec, overBudget(wait));
    }
    c.set('auth', auth);
    c.set('token', token);
    c.set('backend', deps.backend(auth, token, c.req.raw));
    await next();
  });

  const finish = () => {
    app.all('*', (c) => respondError(c, spec, new BrowserCompatError(501,
      `${c.req.method} ${new URL(c.req.url).pathname.replace(/^.*?\/v1\//, '/v1/')} is not supported by Platinum's ${spec.label} compatibility`,
      { code: 'not_implemented' })));
    return app;
  };
  return { app, finish };
}

/** A vendor request body is a few hundred bytes of settings: read at most this much. */
export const BODY_MAX_BYTES = 1024 * 1024;

/** The request's JSON body; an empty body is undefined. A body that is not JSON is the vendor's
 *  400, one over BODY_MAX_BYTES its 413 (read no further than the cap). */
export async function jsonBody(c: any): Promise<unknown> {
  let text: string;
  try { text = await readTextCapped(c.req.raw, BODY_MAX_BYTES); }
  catch (e) {
    if (e instanceof JsonBodyTooLargeError) throw new BrowserCompatError(413, `the request body is over ${BODY_MAX_BYTES} bytes`, { code: 'payload_too_large' });
    throw e;
  }
  if (!text.trim()) return undefined;
  try { return JSON.parse(text); }
  catch { throw new BrowserCompatError(400, 'the request body is not valid JSON', { code: 'bad_request' }); }
}

/**
 * A read that mints a credential (a CDP URL or a live link: each one an audited native write) is
 * charged as one write. Returns the seconds to wait when the org is over its write budget, else
 * null. A read that only would have minted skips the URL instead of failing.
 */
export function mintCharge(c: any, deps: VendorDeps): number | null {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return null;   // charged by the middleware
  return deps.chargeWrite ? deps.chargeWrite(c.get('auth'), 'POST') : null;
}

export const overBudget = (wait: number) =>
  new BrowserCompatError(429, 'too many write requests for this organization; retry shortly', { code: 'rate_limited', retryAfterS: wait });

/** Holds the connection open through `fn` when the deployment can (deps.hold). */
export async function held<T>(c: any, deps: VendorDeps, fn: () => Promise<T>): Promise<T> {
  const restore = deps.hold?.(c);
  try { return await fn(); } finally { restore?.(false); }
}

export { reasonPhrase };
