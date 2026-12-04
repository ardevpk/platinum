// The production BrowserBackend: every call is a /v1/browsers request sent through the control
// plane's own app, in-process (internalRequest.ts, as the volume S3 API does for /v1/volumes). So
// a vendor call meets every rule a native call meets: the API key's scopes, suspension, the
// soft-delete, spend and credit gates, quotas and limits, cross-region routing, idempotency and
// the audit log, with the native handler's own answers. Nothing here touches the database.
//
// The caller's identity rides on the Request (authMiddleware takes it, no second verification).
// The caller's own key also goes along as `Authorization`: a browser another region holds is
// forwarded there by the native router (crossRegionProxy.ts), and that region authenticates the
// caller's credential exactly as it would a direct call. Nothing else ever sees that header.

import { internalRequest } from '../../../internalRequest';
import { cdpPages } from './cdpPages';
import { BrowserCompatError, NativeFieldUnsupported } from './errors';
import {
  OPTIONAL_NATIVE_FIELDS, type AuthCtx, type BrowserBackend, type ListQuery, type LiveMode,
  type NativeBrowser, type NativeCreate, type NativeLiveUrl, type NativeProfile, type OptionalNativeField,
} from './types';

export type Dispatch = (req: Request) => Response | Promise<Response>;

/** Who the caller is to the native audit log and rate limits: the vendor request's own client. */
export const FORWARDED_HEADERS = ['x-pt-peer-ip', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'user-agent'];

const BASE = '/v1/browsers';

/** Optional create fields this process's native API refused: the native route is this very
 *  process, so once refused, always refused until a deploy. Asked again only after a restart,
 *  which spares every later create the refused attempt (and its audit row). */
const unserved = new Set<OptionalNativeField>();
const seg = (id: string) => encodeURIComponent(id);

/** The keys a strict native body refused (zod: `body: Unrecognized key(s): "a", "b"`). */
export function unrecognizedKeys(message: string): string[] {
  const keys: string[] = [];
  for (const part of message.split('; ')) {
    const m = /^body: Unrecognized keys?: (.+)$/.exec(part);
    if (m) for (const q of m[1].matchAll(/"([^"]+)"/g)) keys.push(q[1]);
  }
  return keys;
}

/** A native refusal as a BrowserCompatError: the native status, code and message, unchanged. */
export function fromNative(status: number, body: any, retryAfter?: string | null): BrowserCompatError {
  const message = typeof body?.error === 'string' ? body.error : typeof body === 'string' && body ? body : `request failed (${status})`;
  const ra = retryAfter ? Number(retryAfter) : NaN;
  return new BrowserCompatError(status, message, {
    code: typeof body?.code === 'string' ? body.code : undefined,
    retryAfterS: Number.isFinite(ra) && ra > 0 ? ra : undefined,
  });
}

export function nativeBackend(opts: { auth: AuthCtx; token: string; dispatch: Dispatch; from: Request }): BrowserBackend {
  const { auth, token, dispatch, from } = opts;

  async function call<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<{ status: number; body: T; headers: Headers }> {
    const headers = new Headers();
    for (const h of FORWARDED_HEADERS) { const v = from.headers.get(h); if (v !== null) headers.set(h, v); }
    headers.set('authorization', `Bearer ${token}`);
    for (const [k, v] of Object.entries(extra ?? {})) headers.set(k, v);
    const init: RequestInit = { method, headers };
    if (body !== undefined) { init.body = JSON.stringify(body); headers.set('content-type', 'application/json'); }
    const res = await dispatch(internalRequest(BASE + path, init, auth));
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    if (res.status >= 400) throw Object.assign(fromNative(res.status, parsed, res.headers.get('retry-after')), { nativeBody: parsed });
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  const backend: BrowserBackend = {
    orgId: auth.orgId,

    async create(body: NativeCreate, o?: { idempotencyKey?: string }) {
      const known = OPTIONAL_NATIVE_FIELDS.filter((f) => body[f] !== undefined && unserved.has(f));
      if (known.length) throw new NativeFieldUnsupported(known, 'refused earlier by this process');
      try {
        const res = await call<NativeBrowser & { cdp_url: string }>('POST', '', body, o?.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : undefined);
        return res.body;
      } catch (e) {
        if (e instanceof BrowserCompatError && e.status === 400) {
          const keys = unrecognizedKeys(e.message);
          if (keys.length && keys.every((k) => (OPTIONAL_NATIVE_FIELDS as readonly string[]).includes(k))) {
            for (const k of keys) unserved.add(k as OptionalNativeField);
            throw new NativeFieldUnsupported(keys as OptionalNativeField[], e.message);
          }
        }
        throw e;
      }
    },

    async get(id) {
      return (await call<NativeBrowser>('GET', `/${seg(id)}`)).body;
    },

    async list(q: ListQuery) {
      const qs = new URLSearchParams({ limit: String(q.limit), offset: String(q.offset) });
      for (const [k, v] of Object.entries(q.metadata ?? {})) qs.append(`metadata[${k}]`, v);
      const r = (await call<{ rows: NativeBrowser[]; total: number; has_more: boolean }>('GET', `?${qs}`)).body;
      return { rows: r.rows ?? [], total: r.total ?? 0, has_more: !!r.has_more };
    },

    async delete(id) {
      await call('DELETE', `/${seg(id)}`);
    },

    async cdpUrl(id, ttlSeconds) {
      return (await call<{ cdp_url: string; expires_at: string }>('POST', `/${seg(id)}/cdp-url`, ttlSeconds ? { ttl_seconds: ttlSeconds } : {})).body;
    },

    async liveUrl(id, mode: LiveMode, ttlSeconds) {
      return (await call<NativeLiveUrl>('POST', `/${seg(id)}/live-url`, { mode, ...(ttlSeconds ? { ttl_seconds: ttlSeconds } : {}) })).body;
    },

    async pages(id) {
      const { cdp_url } = await backend.cdpUrl(id, 60);
      return cdpPages(cdp_url);
    },

    async saveProfile(browserId, profileId) {
      await call('POST', `/${seg(browserId)}/save-profile`, { profile_id: profileId });
    },

    async createProfile(input) {
      return (await call<NativeProfile>('POST', '/profiles', input)).body;
    },

    async getProfile(id) {
      return (await call<NativeProfile>('GET', `/profiles/${seg(id)}`)).body;
    },

    async deleteProfile(id) {
      await call('DELETE', `/profiles/${seg(id)}`);
    },

    async listProfiles(q: ListQuery) {
      const qs = new URLSearchParams({ limit: String(q.limit), offset: String(q.offset) });
      for (const [k, v] of Object.entries(q.metadata ?? {})) qs.append(`metadata[${k}]`, v);
      const r = (await call<{ rows: NativeProfile[]; total: number; has_more: boolean }>('GET', `/profiles?${qs}`)).body;
      return { rows: r.rows ?? [], total: r.total ?? 0, has_more: !!r.has_more };
    },

    async updateProfile(id, patch) {
      return (await call<NativeProfile>('PATCH', `/profiles/${seg(id)}`, patch)).body;
    },
  };
  return backend;
}
