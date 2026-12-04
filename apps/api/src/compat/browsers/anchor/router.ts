// The Anchor Browser sessions and profiles API (the paths the official SDKs call, under their base
// URL) on Platinum browsers. Mounted at /compat/anchor (mount.ts), so
//   createAnchorbrowserClient({ baseUrl: 'https://api.platinum.dev/compat/anchor', auth: () => 'pt_live_…' })
//   new Anchorbrowser(api_key='pt_live_…', base_url='https://api.platinum.dev/compat/anchor')   # Python
// creates, reads, lists and ends Platinum browsers, and its profiles are Platinum profiles.
// Mapping and refusals: map.ts. Anything else Anchor serves (agent tasks, tools, mouse and
// keyboard, recordings, …) answers 501.

import { cdpOpen } from '../core/cdpPages';
import { BrowserCompatError, badRequest, notFound, unsupported } from '../core/errors';
import { BOOK, LINKABLE, PROFILE_BOOK, bodyObject, boolField, intParam, linkTtlSeconds, onlyKnown, stringField } from '../core/mapping';
import { allSessions, connectUrlFor, createSession, pageOf, profileByName, releaseSession, walkList, walkProfiles } from '../core/session';
import type { BrowserBackend, NativeBrowser, NativeProfile } from '../core/types';
import { held, jsonBody, mintCharge, overBudget, vendorApp, type VendorApp, type VendorDeps } from '../core/vendorApp';
import { FIELD_NAMES, LABEL, VENDOR, createBody, envelope, listRowOf, profileOf, sessionOf, statusOf, tagsOfBrowser } from './map';

const LIMITS = [10, 20, 50];

const liveMode = (b: NativeBrowser) => (b.metadata?.[BOOK.interactive] === 'false' ? 'view' as const : 'control' as const);

/** Ends a session: first saves it into every profile made from it (POST /v1/profiles with
 *  source "session": "stored once the browser session terminates"), then releases it. */
async function endSession(backend: BrowserBackend, id: string): Promise<void> {
  const b = await backend.get(id);
  if (b.status === 'running') {
    const { rows } = await walkProfiles(backend, { metadata: { [PROFILE_BOOK.saveFrom]: id }, want: 100 });
    for (const p of rows) await backend.saveProfile(id, p.id);
  }
  await releaseSession(backend, id);
}

async function profileNamed(backend: BrowserBackend, name: string): Promise<NativeProfile> {
  const p = await profileByName(backend, name);
  if (!p) throw notFound('profile');
  return p;
}

const commaList = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

function dateParam(v: string | undefined, param: string): number | undefined {
  if (v === undefined || v === '') return undefined;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw badRequest(`${param} must be an ISO 8601 timestamp`, param);
  return t;
}

/** The filters GET /v1/sessions and /v1/sessions/all/status share, as a row predicate. */
type SessionFilter = ((b: NativeBrowser) => boolean) & { profileNames: Map<string, string>; needsProfiles: boolean };
function sessionFilter(q: (k: string) => string | undefined): SessionFilter {
  for (const k of ['domains', 'batch_id', 'extra_stealth']) {
    if (q(k) !== undefined) throw unsupported(k, 'this list filter is not served');
  }
  const taskInitiated = q('task_initiated');
  if (taskInitiated !== undefined && taskInitiated !== 'true' && taskInitiated !== 'false') throw badRequest('task_initiated must be true or false', 'task_initiated');
  const proxy = q('proxy');
  if (proxy !== undefined && proxy !== 'true' && proxy !== 'false') throw badRequest('proxy must be true or false', 'proxy');
  const tags = commaList(q('tags'));
  const search = commaList(q('search')).map((s) => s.toLowerCase());
  const from = dateParam(q('created_from'), 'created_from');
  const to = dateParam(q('created_to'), 'created_to');
  const profile = q('profile_name')?.toLowerCase();
  const profileNames = new Map<string, string>();
  return Object.assign((b: NativeBrowser) => {
    const t = tagsOfBrowser(b);
    const created = Date.parse(b.created_at);
    return taskInitiated !== 'true'
      && (proxy === undefined || (proxy === 'true') === !!b.proxy)
      && tags.every((x) => t.includes(x))
      && search.every((s) => t.some((x) => x.toLowerCase().includes(s)))
      && (from === undefined || created >= from) && (to === undefined || created <= to)
      && (!profile || (profileNames.get(b.profile_id ?? b.metadata?.[BOOK.profile] ?? '') ?? '').toLowerCase().includes(profile));
  }, { profileNames, needsProfiles: !!profile });
}

export function anchorRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: ['anchor-api-key'], envelope }, deps);

  // ── sessions ──────────────────────────────────────────────────────────────

  app.post('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const k = createBody(bodyObject(await jsonBody(c)));
    if (k.profile) {
      // A profile asked for by name; with persist, one that does not exist yet is made, to be saved into.
      let p = await profileByName(backend, k.profile.name);
      if (!p && !k.profile.persist) throw notFound('profile');
      if (!p) {
        if (k.profile.name.length > 64) throw badRequest('browser.profile.name must be at most 64 characters on Platinum', 'browser.profile.name');
        p = await backend.createProfile({ name: k.profile.name });
      }
      k.body.profile_id = p.id;
      k.body.metadata = { ...k.body.metadata, [BOOK.profile]: p.id };
      if (k.profile.persist) k.body.persist = true;
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    const b = await held(c, deps, () => createSession(backend, k.body, { idempotencyKey, fieldNames: FIELD_NAMES, soft: k.soft }));
    if (k.initialUrl) await cdpOpen(b.cdp_url, k.initialUrl);
    const [cdp, live] = await Promise.all([
      connectUrlFor(backend, b, k.maxDurationS ?? 86_400),
      backend.liveUrl(b.id, liveMode(b), linkTtlSeconds(b)),
    ]);
    return c.json({ data: { id: b.id, cdp_url: cdp, live_view_url: live.url } });
  });

  app.get('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const page = intParam(c.req.query('page'), 'page', 1, 10_000, 1);
    const limit = intParam(c.req.query('limit'), 'limit', 1, 50, 10);
    if (!LIMITS.includes(limit)) throw badRequest('limit must be 10, 20 or 50', 'limit');
    const sortBy = c.req.query('sort_by') ?? 'created_at';
    if (sortBy !== 'created_at') throw unsupported(`sort_by=${sortBy}`, 'sessions sort by created_at');
    const order = c.req.query('sort_order') ?? 'asc';
    if (order !== 'asc' && order !== 'desc') throw badRequest('sort_order must be asc or desc', 'sort_order');
    const status = c.req.query('status');
    if (status === 'completed') throw unsupported('status=completed', 'an ended session leaves the list on Platinum; GET /v1/sessions/{id} still reads it');
    const keep = sessionFilter((k) => c.req.query(k));
    if (keep.needsProfiles) for (const p of (await walkProfiles(backend, { want: 10_000 })).rows) keep.profileNames.set(p.id, p.name);
    const rows = await allSessions(backend, { keep: (b) => keep(b) && (status === undefined || statusOf(b) === status) });
    // The native list is newest first; Anchor's default order is oldest first.
    if (order === 'asc') rows.reverse();
    return c.json({ data: { sessions: pageOf(rows, page, limit).map(listRowOf), total: rows.length, page, total_pages: Math.ceil(rows.length / limit) } });
  });

  app.get('/v1/sessions/all/status', async (c) => {
    const backend = c.get('backend');
    const keep = sessionFilter((k) => c.req.query(k));
    if (keep.needsProfiles) for (const p of (await walkProfiles(backend, { want: 10_000 })).rows) keep.profileNames.set(p.id, p.name);
    const rows = await allSessions(backend, { keep });
    return c.json({ data: { count: rows.length, items: rows.map((b) => ({ session_id: b.id, status: statusOf(b), tags: tagsOfBrowser(b), created_at: b.created_at })) } });
  });

  // Every live session this organization made through Anchor. A browser made any other way is
  // not an Anchor session and is left alone.
  app.delete('/v1/sessions/all', async (c) => {
    const backend = c.get('backend');
    const { rows } = await walkList(backend, { metadata: { [BOOK.vendor]: VENDOR }, keep: (b) => b.status !== 'failed', want: 10_000 });
    let failed = 0;
    await held(c, deps, async () => {
      for (const b of rows) {
        try { await endSession(backend, b.id); }
        catch (e) { if (!(e instanceof BrowserCompatError)) throw e; failed++; }
      }
    });
    if (failed) {
      throw new BrowserCompatError(502, `${rows.length - failed} of ${rows.length} sessions ended; ${failed} could not be (retry to end them)`, { code: 'release_incomplete' });
    }
    return c.json({ data: { status: 'success' } });
  });

  app.get('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    const b = await backend.get(c.req.param('id'));
    if (!LINKABLE.has(b.status) || mintCharge(c, deps) !== null) return c.json({ data: sessionOf(b, backend.orgId) });
    try {
      const ttl = linkTtlSeconds(b);
      const [cdp, live] = await Promise.all([backend.cdpUrl(b.id, ttl), backend.liveUrl(b.id, liveMode(b), ttl)]);
      return c.json({ data: sessionOf(b, backend.orgId, { cdp_url: cdp.cdp_url, live_view_url: live.url }) });
    } catch (e) {
      if (!(e instanceof BrowserCompatError)) throw e;
      return c.json({ data: sessionOf(await backend.get(b.id), backend.orgId) });
    }
  });

  app.delete('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    await held(c, deps, () => endSession(backend, c.req.param('id')));
    return c.json({ data: { status: 'success' } });
  });

  // The open pages; each page's frontend_url is the session's live link (its page has a tab strip).
  app.get('/v1/sessions/:id/pages', async (c) => {
    const backend = c.get('backend');
    const b = await backend.get(c.req.param('id'));
    if (b.status !== 'running') {
      throw new BrowserCompatError(409, `the session is ${statusOf(b)} (${b.status}); its pages are read while it runs`, { code: 'browser_not_running' });
    }
    const wait = mintCharge(c, deps);
    if (wait !== null) throw overBudget(wait);
    const [live, pages] = await Promise.all([backend.liveUrl(b.id, liveMode(b), linkTtlSeconds(b)), backend.pages(b.id)]);
    return c.json({ data: { count: pages.length, items: pages.map((p) => ({ id: p.id, title: p.title, url: p.url, frontend_url: live.url })) } });
  });

  // ── profiles = Platinum browser profiles, by name ─────────────────────────

  app.post('/v1/profiles', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['name', 'description', 'source', 'session_id', 'dedicated_sticky_ip'], '', LABEL);
    const name = stringField(body.name, 'name');
    if (!name) throw badRequest('name is required', 'name');
    if (name.length > 64) throw badRequest('name must be at most 64 characters on Platinum', 'name');
    const description = stringField(body.description, 'description');
    if (description !== undefined && description.length > 512) throw badRequest('description must be at most 512 characters on Platinum', 'description');
    if (body.source !== undefined && body.source !== 'session') throw badRequest('source must be session', 'source');
    if (boolField(body.dedicated_sticky_ip, 'dedicated_sticky_ip')) throw unsupported('dedicated_sticky_ip', 'a sticky IP per profile is not served');
    const sessionId = stringField(body.session_id, 'session_id');
    if (body.source === 'session' && !sessionId) throw badRequest('session_id is required when source is session', 'session_id');
    if (await profileByName(backend, name)) throw new BrowserCompatError(409, `a profile named "${name}" already exists`, { code: 'name_taken', param: 'name' });
    if (sessionId) {
      const b = await backend.get(sessionId);
      if (b.status !== 'running') throw new BrowserCompatError(409, `the session is ${statusOf(b)}; a profile is made from a running session`, { code: 'browser_not_running' });
    }
    const metadata: Record<string, string> = {};
    if (description) metadata[PROFILE_BOOK.description] = description;
    if (sessionId) metadata[PROFILE_BOOK.saveFrom] = sessionId;
    const p = await backend.createProfile({ name, metadata });
    // Saved now, and again when the session ends through DELETE /v1/sessions/{id}: a session
    // that times out instead still leaves the state it had here.
    if (sessionId) await held(c, deps, () => backend.saveProfile(sessionId, p.id));
    return c.json({ data: { status: 'success' } });
  });

  app.get('/v1/profiles', async (c) => {
    const { rows } = await walkProfiles(c.get('backend'), { want: 10_000 });
    return c.json({ data: { count: rows.length, items: rows.map(profileOf) } });
  });

  app.get('/v1/profiles/:name', async (c) => c.json({ data: profileOf(await profileNamed(c.get('backend'), c.req.param('name'))) }));

  app.delete('/v1/profiles/:name', async (c) => {
    const backend = c.get('backend');
    await backend.deleteProfile((await profileNamed(backend, c.req.param('name'))).id);
    return c.json({ data: { status: 'success' } });
  });

  return finish();
}
