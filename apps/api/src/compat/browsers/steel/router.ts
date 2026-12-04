// The Steel sessions API (the paths the official SDKs call, under their baseURL) on Platinum
// browsers. Mounted at /compat/steel (mount.ts), so
//   new Steel({ steelAPIKey: 'pt_live_…', baseURL: 'https://api.platinum.dev/compat/steel' })
// creates, reads, lists and releases Platinum browsers. Mapping and refusals: map.ts. Anything
// else Steel serves answers 501.

import { ulid } from 'ulid';
import { BrowserCompatError, badRequest, unsupported } from '../core/errors';
import { BOOK, book, bodyObject, linkTtlSeconds } from '../core/mapping';
import { connectUrlFor, createSession, releaseSession, walkList } from '../core/session';
import type { BrowserBackend, NativeBrowser } from '../core/types';
import { held, jsonBody, mintCharge, vendorApp, type VendorApp, type VendorDeps } from '../core/vendorApp';
import { FIELD_NAMES, LABEL, NO_URLS, VENDOR, createBody, envelope, metadataFilter, nativeStatusesFor, sessionOf, type SessionUrls } from './map';

export const LIST_DEFAULT = 50;
export const LIST_MAX = 100;

/** The live links a running session reads with: debugUrl takes input unless debugConfig said
 *  interactive: false; sessionViewerUrl is view-only. `websocketUrl` is minted by the caller. */
async function liveUrls(backend: BrowserBackend, b: NativeBrowser): Promise<Omit<SessionUrls, 'websocketUrl'>> {
  const ttl = linkTtlSeconds(b);
  const interactive = book(b, BOOK.interactive) !== 'false';
  const view = backend.liveUrl(b.id, 'view', ttl);
  const debug = interactive ? backend.liveUrl(b.id, 'control', ttl) : view;
  const [v, d] = await Promise.all([view, debug]);
  return { debugUrl: d.url, sessionViewerUrl: v.url };
}

export function steelRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: ['steel-api-key'], envelope }, deps);

  app.post('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const input = bodyObject(await jsonBody(c));
    const { body, timeoutMs } = createBody(input);
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    // persistProfile without profileId: Steel makes a new profile for the session to save into.
    let made: string | null = null;
    if (body.persist && !body.profile_id) {
      const p = await backend.createProfile({ name: `steel-profile-${ulid().toLowerCase()}` });
      made = p.id;
      body.profile_id = p.id;
      body.metadata = { ...body.metadata, [BOOK.profile]: p.id };
    }
    let b: NativeBrowser & { cdp_url: string };
    try {
      b = await held(c, deps, () => createSession(backend, body, {
        idempotencyKey, fieldNames: FIELD_NAMES, regionAsked: typeof input.region === 'string' ? input.region : undefined,
      }));
    } catch (e) {
      if (made) await backend.deleteProfile(made).catch(() => {});
      throw e;
    }
    const [websocketUrl, links] = await Promise.all([connectUrlFor(backend, b, Math.ceil(timeoutMs / 1000)), liveUrls(backend, b)]);
    return c.json(sessionOf(b, { websocketUrl, ...links }), 201);
  });

  // Cursor paging as Steel's: cursorId is the last id of the page before.
  app.get('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const limitQ = c.req.query('limit');
    const limit = limitQ === undefined ? LIST_DEFAULT : Number(limitQ);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) throw badRequest(`limit must be an integer from 1 to ${LIST_MAX}`, 'limit');
    // Steel lists live and released sessions by default, failed ones only when asked; a released
    // session is not listed on Platinum, so the default is the live ones.
    const status = c.req.query('status') ?? 'live';
    const statuses = nativeStatusesFor(status);
    if (!statuses) throw unsupported(`status=${status}`, 'a released session leaves the list on Platinum; GET /v1/sessions/{id} still reads it');
    for (const k of ['releaseReason', 'signal', 'createdAfter', 'createdBefore']) {
      if (c.req.query(k) !== undefined) throw unsupported(k, 'this list filter is not served');
    }
    const cursor = c.req.query('cursorId') || undefined;
    const page = await walkList(backend, { metadata: metadataFilter(c.req.queries()), keep: (b) => statuses.has(b.status), want: limit, after: cursor });
    if (cursor && !page.cursorFound) throw badRequest('cursorId is not a session of this list', 'cursorId');
    return c.json({
      sessions: page.rows.map((b) => sessionOf(b, NO_URLS)),
      nextCursor: page.more && page.rows.length ? page.rows[page.rows.length - 1].id : null,
    });
  });

  app.get('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    const b = await backend.get(c.req.param('id'));
    // URLs are minted while it runs and the org's write budget allows the mint.
    if (b.status !== 'running' || mintCharge(c, deps) !== null) return c.json(sessionOf(b, NO_URLS));
    try {
      const [cdp, links] = await Promise.all([backend.cdpUrl(b.id, linkTtlSeconds(b)), liveUrls(backend, b)]);
      return c.json(sessionOf(b, { websocketUrl: cdp.cdp_url, ...links }));
    } catch (e) {
      // Stopped between the two reads: the session as it is, with no URLs.
      if (!(e instanceof BrowserCompatError)) throw e;
      return c.json(sessionOf(await backend.get(b.id), NO_URLS));
    }
  });

  app.post('/v1/sessions/:id/release', async (c) => {
    const id = c.req.param('id');
    await held(c, deps, () => releaseSession(c.get('backend'), id));
    return c.json({ success: true, message: `session ${id} released` });
  });

  // Every live session this organization made through Steel. A browser made any other way
  // (the native API, another vendor) is not a Steel session and is left alone.
  app.post('/v1/sessions/release', async (c) => {
    const backend = c.get('backend');
    const { rows } = await walkList(backend, { metadata: { [BOOK.vendor]: VENDOR }, keep: (b) => b.status !== 'failed', want: 10_000 });
    let failed = 0;
    await held(c, deps, async () => {
      for (const b of rows) {
        try { await releaseSession(backend, b.id); }
        catch (e) { if (!(e instanceof BrowserCompatError)) throw e; failed++; }
      }
    });
    if (failed) {
      throw new BrowserCompatError(502, `${rows.length - failed} of ${rows.length} sessions released; ${failed} could not be (retry to release them)`, { code: 'release_incomplete' });
    }
    return c.json({ success: true, message: `${rows.length} sessions released` });
  });

  return finish();
}
