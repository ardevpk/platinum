// /v1/browsers/profiles and /v1/browsers/:id/save-profile: saved browser
// profiles (browsers/profiles.ts). Mounted inside browsersRoute ahead of its
// /:id routes, so it sits behind the same flags.browsers_enabled gate and
// `profiles` is never read as a browser id.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { scopeAllows } from '../scopes';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { BrowserError } from '../browsers/service';
import { MetadataBody, metadataFilter } from '../browsers/metadata';
// One namespace, not named imports: route tests mock this module with only the functions they
// use, and a named import of one they leave out would fail the whole file at link time.
import * as profiles from '../browsers/profiles';

const CreateBody = z.object({
  name: z.string().min(1).max(64),
  // false: a sealed profile, whose state is never downloaded (browsers/profiles.ts).
  exportable: z.boolean().optional(),
  // Owner tags (browsers/metadata.ts): returned on reads, and what GET /profiles?metadata[k]=v matches.
  metadata: MetadataBody.optional(),
}).strict();
// Seal (exportable: false; true is refused on a sealed profile) or replace the metadata.
const PatchBody = z.object({ exportable: z.boolean().optional(), metadata: MetadataBody.optional() }).strict()
  .refine((b) => b.exportable !== undefined || b.metadata !== undefined, { message: 'give exportable or metadata' });
// A guarded save (browsers/profiles.ts SaveGuard): refused unless the browser's cookie jar holds
// cookies for each origin named, so a signed-out browser cannot replace a good profile.
const GuardOrigin = z.string().max(2048).refine((o) => {
  try { const u = new URL(o); return /^https?:$/.test(u.protocol) && u.origin === o; } catch { return false; }
}, { message: 'must be an http(s) origin such as https://example.com (scheme, host and port only)' });
const SaveBody = z.object({
  profile_id: z.string().min(1).max(64),
  require_origins: z.array(GuardOrigin).min(1).max(20).optional(),
  min_cookies: z.number().int().min(1).max(10_000).optional(),
}).strict();

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code, ...refusalFields(e) }, e.status as any);
    throw e;
  }
}

// A refused guarded save (profiles.ts ProfileSaveRefused) also says which origins fell short and how
// many cookies the jar held: never a cookie's name or value. Read by shape, not class: route tests
// mock the profiles module with only the functions they use.
function refusalFields(e: BrowserError): Record<string, unknown> {
  const r = e as BrowserError & { missing?: unknown; cookieCount?: unknown };
  return Array.isArray(r.missing) ? { missing_origins: r.missing, cookie_count: r.cookieCount } : {};
}

const on = (id: string | null, ok: boolean) =>
  ({ resourceType: 'browser_profile', resourceId: id, status: ok ? 'ok' as const : 'error' as const });

// Reading a profile's state hands out live session cookies: a write-class
// capability, so a browsers:read key may see the metadata but not the state.
const mayReadState = (auth: AuthCtx) => !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'browsers', 'write');

export const browserProfilesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/profiles', async (c) => {
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const res = await answer(c, () => profiles.createProfile(c.get('auth'), parsed.data), 201);
    const body = res.status < 400 ? await res.clone().json() : null;
    await audit(c, 'browser.profile_create', { ...on(body?.id ?? null, res.status < 400), metadata: { exportable: parsed.data.exportable ?? true } });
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
    const { profile_id, require_origins, min_cookies } = parsed.data;
    const guard = { ...(require_origins ? { require_origins } : {}), ...(min_cookies !== undefined ? { min_cookies } : {}) };
    const res = await answer(c, () => profiles.saveProfile(c.get('auth'), id, profile_id, guard));
    // A guarded save says so, and a refusal its code: a refused guard is a signed-out browser someone tried to save.
    const meta: Record<string, unknown> = { browser_id: id };
    if (require_origins || min_cookies !== undefined) meta.guarded = true;
    if (res.status >= 400) meta.code = (await res.clone().json().catch(() => null))?.code ?? null;
    await audit(c, 'browser.save_profile', { ...on(profile_id, res.status < 400), metadata: meta });
    return res;
  });
