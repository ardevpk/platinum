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
import { browserAccountsEnabled } from '../config';
// One namespace, not named imports: route tests mock this module with only the functions they
// use, and a named import of one they leave out would fail the whole file at link time.
import * as profiles from '../browsers/profiles';

const NAME_MAX = 64;
export const EXTERNAL_ID_MAX = 128;
const EXTERNAL_ID_MSG = `an external_id is 1-${EXTERNAL_ID_MAX} of A-Z a-z 0-9 _ . : @ = + -`;
/** The caller's own id for a profile (its account id): unique in the org (browsers/profiles.ts). */
const ExternalId = z.string().min(1, EXTERNAL_ID_MSG).max(EXTERNAL_ID_MAX, EXTERNAL_ID_MSG).regex(/^[A-Za-z0-9_.:@=+-]+$/, EXTERNAL_ID_MSG);

const CreateBody = z.object({
  // Optional with an external_id: the profile is then named after it.
  name: z.string().min(1).max(NAME_MAX).optional(),
  // false: a sealed profile, whose state is never downloaded (browsers/profiles.ts).
  exportable: z.boolean().optional(),
  // Owner tags (browsers/metadata.ts): returned on reads, and what GET /profiles?metadata[k]=v matches.
  metadata: MetadataBody.optional(),
  // The caller's own id for the profile: the create is idempotent on it. Behind the org's browserAccounts grant.
  external_id: ExternalId.optional(),
}).strict()
  .refine((b) => b.name !== undefined || b.external_id !== undefined, { message: 'give a name (or an external_id)', path: ['name'] })
  .refine((b) => b.name !== undefined || (b.external_id ?? '').length <= NAME_MAX,
    { message: `give a name when the external_id is over ${NAME_MAX} characters`, path: ['name'] });
// Seal (exportable: false; true is refused on a sealed profile), replace the metadata, or set or
// clear (null) the external_id.
const PatchBody = z.object({ exportable: z.boolean().optional(), metadata: MetadataBody.optional(), external_id: ExternalId.nullable().optional() }).strict()
  .refine((b) => b.exportable !== undefined || b.metadata !== undefined || b.external_id !== undefined, { message: 'give exportable, metadata or external_id' });
const SaveBody = z.object({ profile_id: z.string().min(1).max(64) }).strict();

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code, ...e.extra }, e.status as any);
    throw e;
  }
}

// Browser profile accounts are off unless the org has limits.org_overrides[org].browserAccounts (config.ts).
export const ACCOUNTS_NOT_ENABLED = 'browser_accounts_not_enabled';
// The same grant turns on exclusive creates (api/browsers.ts), usage.final (browsers/usage.ts) and
// GET /profiles/:id/usage.
export const accountsOn = (auth: AuthCtx) => browserAccountsEnabled(auth.orgId, auth.role === 'admin');
export const accountsOff = (c: any, what = 'external_id on browser profiles') => c.json({
  error: `${what} is not enabled for this organization`, code: ACCOUNTS_NOT_ENABLED,
}, 403);

const on = (id: string | null, ok: boolean) =>
  ({ resourceType: 'browser_profile', resourceId: id, status: ok ? 'ok' as const : 'error' as const });

// Reading a profile's state hands out live session cookies: a write-class
// capability, so a browsers:read key may see the metadata but not the state.
const mayReadState = (auth: AuthCtx) => !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'browsers', 'write');

export const browserProfilesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/profiles', async (c) => {
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const xid = parsed.data.external_id !== undefined;
    if (xid && !accountsOn(c.get('auth'))) return accountsOff(c);
    let res = await answer(c, () => profiles.createProfile(c.get('auth'), parsed.data), 201);
    const body = res.status < 400 ? await res.clone().json() : null;
    // An external_id the org already has answers that profile, as it is: 200, `created: false`.
    if (body?.created === false) res = c.json(body, 200);
    await audit(c, 'browser.profile_create', {
      ...on(body?.id ?? null, res.status < 400),
      metadata: { exportable: parsed.data.exportable ?? true, ...(xid ? { external_id: true, created: body?.created ?? null } : {}) },
    });
    return res;
  })

  .get('/profiles', async (c) => {
    // metadata[key]=value (browsers/metadata.ts): exact, every pair.
    const filter = metadataFilter(c.req.queries());
    if ('error' in filter) return c.json({ error: filter.error, code: 'bad_request' }, 400);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    // ?external_id=: the one profile with it.
    const xid = c.req.queries('external_id');
    if (xid && (xid.length !== 1 || !xid[0] || xid[0].length > EXTERNAL_ID_MAX)) {
      return c.json({ error: `external_id: give one value of 1-${EXTERNAL_ID_MAX} characters`, code: 'bad_request' }, 400);
    }
    if (xid && !accountsOn(c.get('auth'))) return accountsOff(c);
    return c.json(await profiles.listProfiles(c.get('auth'), limit, offset, filter.match, xid?.[0]));
  })

  .get('/profiles/:id', (c) => answer(c, () => profiles.getProfile(c.get('auth'), c.req.param('id'))))

  // What the profile's browsers sent, through the residential proxy too (browser profile accounts).
  .get('/profiles/:id/usage', (c) => {
    const auth = c.get('auth');
    if (!accountsOn(auth)) return accountsOff(c, 'usage of browser profiles');
    return answer(c, () => profiles.getProfileUsage(auth, c.req.param('id')));
  })

  .patch('/profiles/:id', async (c) => {
    const pid = c.req.param('id');
    const parsed = PatchBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    if (parsed.data.external_id !== undefined && !accountsOn(c.get('auth'))) return accountsOff(c);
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
    const res = await answer(c, () => profiles.saveProfile(c.get('auth'), id, parsed.data.profile_id));
    await audit(c, 'browser.save_profile', { ...on(parsed.data.profile_id, res.status < 400), metadata: { browser_id: id } });
    return res;
  });
