// The Kernel browsers and profiles API (the paths the official SDKs call, under their baseURL) on
// Platinum browsers. Mounted at /compat/kernel (mount.ts), so
//   new Kernel({ apiKey: 'pt_live_…', baseURL: 'https://api.platinum.dev/compat/kernel' })
// creates, reads, lists and deletes Platinum browsers, and its profiles are Platinum profiles.
// Mapping and refusals: map.ts. Anything else Kernel serves answers 501.

import { ulid } from 'ulid';
import { cdpOpen } from '../core/cdpPages';
import { BrowserCompatError, badRequest, notFound, unsupported } from '../core/errors';
import { BOOK, LINKABLE, METADATA_FILTER_MAX, TTL_MAX_S, bodyObject, checkCallerKey, intParam, linkTtlSeconds, onlyKnown, stringField } from '../core/mapping';
import {
  connectUrlFor, createSession, isBrowserId, isProfileId, profileByName, releaseSession, walkList, walkProfiles,
} from '../core/session';
import type { BrowserBackend, NativeBrowser, NativeProfile } from '../core/types';
import { held, jsonBody, mintCharge, vendorApp, type VendorApp, type VendorDeps } from '../core/vendorApp';
import { LABEL, REGIONS, VENDOR, browserOf, createBody, envelope, listedStatuses, profileName, profileOf } from './map';

export const LIST_DEFAULT = 20;
export const LIST_MAX = 100;

const alive = (b: NativeBrowser) => b.status !== 'deleted' && b.status !== 'failed';

/** A browser by id, or by the name it was created with (Kernel's id_or_name). */
async function browserFor(backend: BrowserBackend, idOrName: string, includeDeleted = false): Promise<NativeBrowser> {
  let b: NativeBrowser | undefined;
  if (isBrowserId(idOrName)) b = await backend.get(idOrName);
  else b = (await walkList(backend, { keep: (x) => x.name === idOrName && alive(x), want: 1 })).rows[0];
  if (!b || (b.status === 'deleted' && !includeDeleted)) throw notFound('browser');
  return b;
}

async function profileFor(backend: BrowserBackend, idOrName: string): Promise<NativeProfile> {
  if (isProfileId(idOrName)) return backend.getProfile(idOrName);
  const p = await profileByName(backend, idOrName);
  if (!p) throw notFound('profile');
  return p;
}

/** Kernel's offset paging: X-Has-More and X-Next-Offset (0 on the last page). */
function paged(c: any, rows: unknown[], offset: number, more: boolean) {
  c.header('X-Has-More', String(more));
  c.header('X-Next-Offset', String(more ? offset + rows.length : 0));
  return c.json(rows);
}

export function kernelRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: [], envelope }, deps);

  // ── browsers ──────────────────────────────────────────────────────────────

  app.post('/browsers', async (c) => {
    const backend = c.get('backend');
    const input = bodyObject(await jsonBody(c));
    const k = createBody(input);
    let profile: NativeProfile | null = null;
    if (k.profileName) {
      profile = await profileByName(backend, k.profileName);
      if (!profile) throw notFound('profile');
      k.body.profile_id = profile.id;
      k.body.metadata = { ...k.body.metadata, [BOOK.profile]: profile.id };
    }
    // Kernel names are unique among a project's active browsers: GET /browsers/{name} finds one.
    const name = k.body.name;
    if (name && (await walkList(backend, { keep: (x) => x.name === name && alive(x), want: 1 })).rows.length) {
      throw new BrowserCompatError(409, `a browser named "${name}" is already active`, { code: 'conflict', param: 'name' });
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    const b = await held(c, deps, () => createSession(backend, k.body, {
      idempotencyKey, fieldNames: k.fieldNames, soft: k.soft, regionAsked: typeof input.region === 'string' ? input.region : undefined,
    }));
    if (k.startUrl) await cdpOpen(b.cdp_url, k.startUrl);
    // A Kernel browser's URLs live as long as it does: the longest a Platinum URL lives.
    const [cdp, live] = await Promise.all([connectUrlFor(backend, b, TTL_MAX_S), backend.liveUrl(b.id, 'control', TTL_MAX_S)]);
    if (k.body.profile_id && !profile) profile = await backend.getProfile(k.body.profile_id).catch(() => null);
    return c.json({ ...browserOf(b, { cdp, live: live.url }, profile), ...(k.startUrl ? { start_url: k.startUrl } : {}) }, 200);
  });

  app.get('/browsers', async (c) => {
    const backend = c.get('backend');
    const limit = intParam(c.req.query('limit'), 'limit', 1, LIST_MAX, LIST_DEFAULT);
    const offset = intParam(c.req.query('offset'), 'offset', 0, 10_000, 0);
    if (c.req.query('include_deleted') === 'true') {
      throw unsupported('include_deleted', 'a deleted browser leaves the list on Platinum; GET /browsers/{id}?include_deleted=true still reads it');
    }
    const status = c.req.query('status');
    const statuses = listedStatuses(status);
    if (!statuses) throw unsupported(`status=${status}`, 'a deleted browser leaves the list on Platinum; GET /browsers/{id}?include_deleted=true still reads it');
    const region = c.req.query('region');
    if (region !== undefined && !(region in REGIONS)) throw badRequest('region must be one of us-east, us-west, eu-west, ap-southeast', 'region');
    const query = c.req.query('query')?.toLowerCase();
    const tags = tagFilter(c.req.queries());
    const { rows, more } = await walkList(backend, {
      // The native filter takes up to METADATA_FILTER_MAX pairs; more are matched here.
      metadata: tags && Object.keys(tags).length <= METADATA_FILTER_MAX ? tags : undefined,
      keep: (b) => statuses.has(b.status)
        && Object.entries(tags ?? {}).every(([k, v]) => b.metadata?.[k] === v)
        && (region === undefined || browserOf(b, { cdp: '' }).region === region)
        && (!query || [b.id, b.name ?? '', b.profile_id ?? b.metadata?.[BOOK.profile] ?? ''].some((v) => v.toLowerCase().includes(query))),
      want: offset + limit,
    });
    // List rows carry no URLs: GET /browsers/{id} mints them.
    return paged(c, rows.slice(offset).map((b) => browserOf(b, { cdp: '' })), offset, more);
  });

  app.get('/browsers/:id', async (c) => {
    const backend = c.get('backend');
    const b = await browserFor(backend, c.req.param('id'), c.req.query('include_deleted') === 'true');
    const cost = c.req.query('include_cost') === 'true' ? { cost: { status: 'unavailable' } } : {};
    // URLs are minted while it runs (a paused browser wakes when a client connects) and the org's
    // write budget allows the mint.
    if (!LINKABLE.has(b.status) || mintCharge(c, deps) !== null) return c.json({ ...browserOf(b, { cdp: '' }), ...cost });
    try {
      const [cdp, live] = await Promise.all([backend.cdpUrl(b.id, TTL_MAX_S), backend.liveUrl(b.id, 'control', TTL_MAX_S)]);
      return c.json({ ...browserOf(b, { cdp: cdp.cdp_url, live: live.url }), ...cost });
    } catch (e) {
      if (!(e instanceof BrowserCompatError)) throw e;
      return c.json({ ...browserOf(await backend.get(b.id), { cdp: '' }), ...cost });
    }
  });

  app.delete('/browsers/:id', async (c) => {
    const backend = c.get('backend');
    const b = await browserFor(backend, c.req.param('id'), true);
    await held(c, deps, () => releaseSession(backend, b.id));
    return c.body(null, 204);
  });

  // read: a view-only live link; control: one that takes input.
  app.post('/browsers/:id/live_view', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['scope', 'ttl_seconds'], '', LABEL);
    const scope = body.scope ?? 'read';
    if (scope !== 'read' && scope !== 'control') throw badRequest('scope must be read or control', 'scope');
    if (body.ttl_seconds !== undefined && (typeof body.ttl_seconds !== 'number' || !Number.isInteger(body.ttl_seconds) || body.ttl_seconds < 1)) {
      throw badRequest('ttl_seconds must be a positive integer', 'ttl_seconds');
    }
    const b = await browserFor(backend, c.req.param('id'));
    if (!LINKABLE.has(b.status)) throw new BrowserCompatError(409, `the browser is ${b.status}; a live view exists while it runs`, { code: 'browser_not_running' });
    // Without ttl_seconds Kernel's link lives as long as the browser: here, as long as a link can.
    const live = await backend.liveUrl(b.id, scope === 'read' ? 'view' : 'control', linkTtlSeconds(b, (body.ttl_seconds as number | undefined) ?? TTL_MAX_S));
    return c.json({ scope, url: live.url, expires_at: live.expires_at });
  });

  // Save the running browser into a profile: an existing one by id, or by name (made if missing).
  app.post('/browsers/:id/profiles', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['id', 'name'], '', LABEL);
    const id = stringField(body.id, 'id');
    const name = profileName(body.name);
    if (!id === !name) throw badRequest('give exactly one of id or name', id ? 'name' : 'id');
    const b = await browserFor(backend, c.req.param('id'));
    let p = id ? await backend.getProfile(id) : await profileByName(backend, name!);
    if (!p) p = await backend.createProfile({ name: name! });
    await held(c, deps, () => backend.saveProfile(b.id, p!.id));
    return c.json(profileOf(await backend.getProfile(p.id)));
  });

  // ── profiles ──────────────────────────────────────────────────────────────

  app.post('/profiles', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['name'], '', LABEL);
    const name = profileName(body.name) ?? `kernel-profile-${ulid().toLowerCase()}`;
    return c.json(profileOf(await backend.createProfile({ name })));
  });

  app.get('/profiles', async (c) => {
    const backend = c.get('backend');
    const limit = intParam(c.req.query('limit'), 'limit', 1, LIST_MAX, LIST_DEFAULT);
    const offset = intParam(c.req.query('offset'), 'offset', 0, 10_000, 0);
    const name = c.req.query('name')?.toLowerCase();
    const query = c.req.query('query')?.toLowerCase();
    const { rows, more } = await walkProfiles(backend, {
      keep: (p) => (name === undefined || p.name.toLowerCase() === name)
        && (!query || p.name.toLowerCase().includes(query) || p.id.toLowerCase().includes(query)),
      want: offset + limit,
    });
    return paged(c, rows.slice(offset).map(profileOf), offset, more);
  });

  app.get('/profiles/:id', async (c) => c.json(profileOf(await profileFor(c.get('backend'), c.req.param('id')))));

  app.delete('/profiles/:id', async (c) => {
    const backend = c.get('backend');
    await backend.deleteProfile((await profileFor(backend, c.req.param('id'))).id);
    return c.body(null, 204);
  });

  return finish();
}

/** tags[key]=value query pairs (Kernel's deepObject filter), exact match, every pair. */
export function tagFilter(queries: Record<string, string[]>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, vs] of Object.entries(queries)) {
    const m = /^tags\[(.+)\]$/.exec(k);
    if (!m) continue;
    checkCallerKey(m[1], 'tags');
    if (vs.length !== 1) throw badRequest(`tags[${m[1]}] may be given once`, 'tags');
    out[m[1]] = vs[0];
  }
  return Object.keys(out).length ? out : undefined;
}
