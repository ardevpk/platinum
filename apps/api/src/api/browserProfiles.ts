// /v1/browsers/profiles, /v1/browsers/:id/save-profile and /v1/browsers/:id/load-profile: saved
// browser profiles (browsers/profiles.ts). Mounted inside browsersRoute ahead of its
// /:id routes, so it sits behind the same flags.browsers_enabled gate and
// `profiles` is never read as a browser id. A full profile (format full) adds
// /archive (a raw tar.zst up and down), /versions and /rollback.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { scopeAllows } from '../scopes';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { suspendServerIdleTimeout } from '../responseStream';
import { archiveLimits } from '../browsers/profileArchive';
import { BrowserError } from '../browsers/service';
import { MetadataBody, metadataFilter, reservedMetadataKeys, reservedMetadataRefusal } from '../browsers/metadata';
import { internalAuth } from '../internalRequest';
// One namespace, not named imports: route tests mock this module with only the functions they
// use, and a named import of one they leave out would fail the whole file at link time.
import * as profiles from '../browsers/profiles';

const Format = z.enum(['state', 'full']);
const CreateBody = z.object({
  name: z.string().min(1).max(64),
  // 'full': the whole Chromium profile directory, kept as sealed archive versions (browsers/profileArchive.ts).
  format: Format.optional(),
  // false: a sealed profile, whose state is never downloaded (browsers/profiles.ts).
  exportable: z.boolean().optional(),
  // Owner tags (browsers/metadata.ts): returned on reads, and what GET /profiles?metadata[k]=v matches.
  metadata: MetadataBody.optional(),
}).strict();
// Seal (exportable: false; true is refused on a sealed profile) or replace the metadata.
const PatchBody = z.object({ exportable: z.boolean().optional(), metadata: MetadataBody.optional() }).strict()
  .refine((b) => b.exportable !== undefined || b.metadata !== undefined, { message: 'give exportable or metadata' });
const SaveBody = z.object({
  profile_id: z.string().min(1).max(64),
  // The profile's own format when left out. 'full' restarts the browser's Chromium.
  format: Format.optional(),
  // Full only: keep the Cache API storage of service workers.
  service_worker_cache: z.boolean().optional(),
}).strict().refine((b) => b.service_worker_cache === undefined || b.format !== 'state', { message: 'service_worker_cache applies to format full' });
const RollbackBody = z.object({ version: z.number().int().min(1) }).strict();
const LoadBody = z.object({ profile_id: z.string().min(1).max(64) }).strict();

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof BrowserError) {
      if (e.retryAfterS) c.header('Retry-After', String(e.retryAfterS));
      return c.json({ error: e.message, code: e.code, ...e.extra }, e.status as any);
    }
    throw e;
  }
}

const on = (id: string | null, ok: boolean) =>
  ({ resourceType: 'browser_profile', resourceId: id, status: ok ? 'ok' as const : 'error' as const });

// Reading a profile's state hands out live session cookies: a write-class
// capability, so a browsers:read key may see the metadata but not the state.
const mayReadState = (auth: AuthCtx) => !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'browsers', 'write');

// A full save or an archive upload can take longer than the server's idle timeout holds a silent connection.
async function held<T>(c: any, fn: () => Promise<T>): Promise<T> {
  const restore = suspendServerIdleTimeout(c.env, c.req.raw);
  try { return await fn(); } finally { restore(false); }
}

export const browserProfilesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/profiles', async (c) => {
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    // `pt.compat.` metadata is the SDK compatibility layer's alone (browsers/metadata.ts).
    const reserved = reservedMetadataKeys(parsed.data.metadata);
    if (reserved.length && !internalAuth(c.req.raw)) return c.json(reservedMetadataRefusal(reserved), 400);
    const res = await answer(c, () => profiles.createProfile(c.get('auth'), parsed.data), 201);
    const body = res.status < 400 ? await res.clone().json() : null;
    await audit(c, 'browser.profile_create', { ...on(body?.id ?? null, res.status < 400), metadata: { exportable: parsed.data.exportable ?? true, format: parsed.data.format ?? 'state' } });
    return res;
  })

  .get('/profiles', async (c) => {
    // metadata[key]=value (browsers/metadata.ts): exact, every pair.
    const filter = metadataFilter(c.req.queries());
    if ('error' in filter) return c.json({ error: filter.error, code: 'bad_request' }, 400);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    return c.json(await profiles.listProfiles(c.get('auth'), limit, offset, filter.match));
  })

  .get('/profiles/:id', (c) => answer(c, () => profiles.getProfile(c.get('auth'), c.req.param('id'))))

  .patch('/profiles/:id', async (c) => {
    const pid = c.req.param('id');
    const parsed = PatchBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const reserved = reservedMetadataKeys(parsed.data.metadata);
    if (reserved.length && !internalAuth(c.req.raw)) return c.json(reservedMetadataRefusal(reserved), 400);
    const res = await answer(c, () => profiles.updateProfile(c.get('auth'), pid, parsed.data));
    // The fields asked for (never the tags' values), a seal by name, a refusal by its code.
    const meta: Record<string, unknown> = { fields: Object.keys(parsed.data).sort() };
    if (parsed.data.exportable !== undefined) meta.exportable = parsed.data.exportable;
    if (res.status >= 400) meta.code = (await res.clone().json().catch(() => null))?.code ?? null;
    await audit(c, 'browser.profile_update', { ...on(pid, res.status < 400), metadata: meta });
    return res;
  })

  .delete('/profiles/:id', async (c) => {
    const pid = c.req.param('id');
    const res = await answer(c, () => profiles.deleteProfile(c.get('auth'), pid));
    await audit(c, 'browser.profile_delete', on(pid, res.status < 400));
    return res;
  })

  .put('/profiles/:id/state', async (c) => {
    const pid = c.req.param('id');
    let body: unknown;
    try { body = JSON.parse(await readTextCapped(c.req.raw, profiles.MAX_PROFILE_STATE_BYTES)); }
    catch (e) {
      await audit(c, 'browser.profile_upload', on(pid, false));
      if (e instanceof JsonBodyTooLargeError) {
        return c.json({ error: `a profile state is at most ${profiles.MAX_PROFILE_STATE_BYTES} bytes`, code: 'payload_too_large', max_bytes: profiles.MAX_PROFILE_STATE_BYTES }, 413);
      }
      return c.json({ error: 'body: expected a storage state JSON object', code: 'bad_request' }, 400);
    }
    const res = await answer(c, () => profiles.putProfileState(c.get('auth'), pid, body));
    await audit(c, 'browser.profile_upload', on(pid, res.status < 400));
    return res;
  })

  .get('/profiles/:id/state', async (c) => {
    const auth = c.get('auth');
    const pid = c.req.param('id');
    if (!mayReadState(auth)) {
      await audit(c, 'browser.profile_download', on(pid, false));
      return c.json({ error: 'reading a profile state needs browsers:write', code: 'forbidden' }, 403);
    }
    try {
      const { json } = await profiles.getProfileState(auth, pid);
      // A credential leaves: every download is recorded.
      await audit(c, 'browser.profile_download', on(pid, true));
      return c.body(json, 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    } catch (e) {
      // A refusal says why: a sealed profile's (profile_sealed) is a download someone tried.
      await audit(c, 'browser.profile_download', { ...on(pid, false), ...(e instanceof BrowserError ? { metadata: { code: e.code } } : {}) });
      if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }
  })

  .post('/:id/save-profile', async (c) => {
    const id = c.req.param('id');
    const parsed = SaveBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const { profile_id, format, service_worker_cache } = parsed.data;
    const res = await held(c, () => answer(c, () => profiles.saveProfile(c.get('auth'), id, profile_id, { format, serviceWorkerCache: service_worker_cache })));
    const meta: Record<string, unknown> = { browser_id: id };
    if (res.status < 400) {
      const b = await res.clone().json().catch(() => null);
      if (b?.format === 'full') { meta.format = 'full'; meta.version = b.archive?.version ?? null; }
    } else {
      if (format) meta.format = format;
      // A refusal says why: a sealed browser's (profile_sealed) is an export someone tried.
      const code = ((await res.clone().json().catch(() => null)) as any)?.code ?? null;
      if (code) meta.code = code;
    }
    await audit(c, 'browser.save_profile', { ...on(profile_id, res.status < 400), metadata: meta });
    return res;
  })

  // The mirror of save-profile: the profile into a running browser, replacing what it stores. A full
  // profile restarts its Chromium, so the call is held like a full save.
  .post('/:id/load-profile', async (c) => {
    const id = c.req.param('id');
    const parsed = LoadBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const { profile_id } = parsed.data;
    const res = await held(c, () => answer(c, () => profiles.loadProfile(c.get('auth'), id, profile_id)));
    const meta: Record<string, unknown> = { browser_id: id };
    if (res.status < 400) {
      const b = await res.clone().json().catch(() => null);
      if (b?.format === 'full') { meta.format = 'full'; meta.version = b.archive?.version ?? null; }
    } else meta.code = (await res.clone().json().catch(() => null))?.code ?? null;
    await audit(c, 'browser.load_profile', { ...on(profile_id, res.status < 400), metadata: meta });
    return res;
  })

  // A full profile's archive: a raw tar.zst of a Chromium user-data-dir, checked whole before it
  // is kept (browsers/profileArchive.ts), sealed at rest, never echoed.
  .put('/profiles/:id/archive', async (c) => {
    const pid = c.req.param('id');
    const max = archiveLimits().maxArchiveBytes;
    const declared = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > max) {
      await audit(c, 'browser.profile_upload', { ...on(pid, false), metadata: { format: 'full', code: 'payload_too_large' } });
      return c.json({ error: `a profile archive is at most ${max} bytes`, code: 'payload_too_large', max_bytes: max }, 413);
    }
    const body = c.req.raw.body;
    if (!body) return c.json({ error: 'body: expected a tar.zst of a Chromium user-data-dir', code: 'bad_request' }, 400);
    let res: Response;
    // Not held past the idle timeout: the body is streaming, and an upload that stops sending is cut off.
    try { res = await answer(c, () => profiles.putProfileArchive(c.get('auth'), pid, body)); }
    catch (e) {
      // The body itself failed: past the request cap, or cut off. Anything else is a fault for apiOnError.
      if ((e as Error)?.name !== 'ArchiveSourceError') throw e;
      const why = (e as { reason?: unknown }).reason;
      res = why instanceof JsonBodyTooLargeError
        ? c.json({ error: `a request body is at most ${why.maxBytes} bytes`, code: 'payload_too_large', max_bytes: why.maxBytes }, 413)
        : c.json({ error: `the upload did not arrive whole: ${(e as Error).message}`, code: 'bad_request' }, 400);
    }
    const code: string | null = res.status >= 400 ? ((await res.clone().json().catch(() => null)) as any)?.code ?? null : null;
    await audit(c, 'browser.profile_upload', { ...on(pid, res.status < 400), metadata: { format: 'full', ...(code ? { code } : {}) } });
    return res;
  })

  .get('/profiles/:id/archive', async (c) => {
    const auth = c.get('auth');
    const pid = c.req.param('id');
    if (!mayReadState(auth)) {
      await audit(c, 'browser.profile_download', { ...on(pid, false), metadata: { format: 'full', code: 'forbidden' } });
      return c.json({ error: 'downloading a profile archive needs browsers:write', code: 'forbidden' }, 403);
    }
    try {
      const { name, archive, stream } = await profiles.getProfileArchive(auth, pid);
      // A credential leaves: every download is recorded.
      await audit(c, 'browser.profile_download', { ...on(pid, true), metadata: { format: 'full', version: archive.version } });
      const file = (name.replace(/[^A-Za-z0-9._-]+/g, '_') || 'profile') + '.tar.zst';
      return c.body(stream, 200, {
        'content-type': 'application/zstd', 'content-length': String(archive.bytes), 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="${file}"`,
        'x-pt-profile-version': String(archive.version), 'x-pt-chromium-version': archive.chromium_version,
      });
    } catch (e) {
      // A sealed profile's refusal (profile_sealed) is a download someone tried.
      await audit(c, 'browser.profile_download', { ...on(pid, false), metadata: { format: 'full', ...(e instanceof BrowserError ? { code: e.code } : {}) } });
      if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }
  })

  // The owner takes a profile's writer lease back from the persist browser that holds it.
  .delete('/profiles/:id/lease', async (c) => {
    const pid = c.req.param('id');
    const res = await answer(c, () => profiles.releaseProfileLease(c.get('auth'), pid));
    await audit(c, 'browser.profile_lease_release', on(pid, res.status < 400));
    return res;
  })

  .get('/profiles/:id/versions', (c) => answer(c, () => profiles.listProfileVersions(c.get('auth'), c.req.param('id'))))

  .post('/profiles/:id/rollback', async (c) => {
    const pid = c.req.param('id');
    const parsed = RollbackBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const res = await answer(c, () => profiles.rollbackProfile(c.get('auth'), pid, parsed.data.version));
    await audit(c, 'browser.profile_rollback', { ...on(pid, res.status < 400), metadata: { version: parsed.data.version } });
    return res;
  });
