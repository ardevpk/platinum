// Session lifecycle steps every vendor shares, on top of a BrowserBackend: create (with the
// native fields a deployment may not serve yet), release (saving a profile first when the vendor
// asked for it), and walking the native list.

import { BrowserCompatError, NativeFieldUnsupported, unsupported } from './errors';
import { BOOK, book } from './mapping';
import type { BrowserBackend, ListPage, NativeBrowser, NativeCreate, NativeProfile, OptionalNativeField } from './types';

/** The vendor's name for each optional native field it can send, for the refusal's message. */
export type FieldNames = Partial<Record<OptionalNativeField, string>>;

const NOT_YET: Record<OptionalNativeField, string> = {
  viewport: 'this Platinum deployment does not set a browser viewport yet (its window follows the browser fingerprint)',
  record: 'this Platinum deployment does not record sessions yet',
  solve_captchas: 'this Platinum deployment does not solve CAPTCHAs by itself yet',
  persist: 'this Platinum deployment cannot save the profile at every stop yet',
};

/**
 * POST /v1/browsers with what the vendor asked. `persist: true` (save the profile back at every
 * stop) is the native API's when it serves it; where it does not yet, the browser is made without
 * it and this layer saves the profile when the session is released (BOOK.persist = "release").
 * Any other optional field a deployment does not serve is refused under the vendor's name for it.
 */
export async function createSession(
  backend: BrowserBackend, body: NativeCreate,
  opts: {
    idempotencyKey?: string; fieldNames: FieldNames;
    /** Called before falling back to saving at release; throws when the vendor's semantics need
     *  more than that (Browserbase saves a context when the client disconnects). */
    beforeReleasePersist?: () => void;
    /** The vendor's region name when it was mapped to another Platinum one: a region refusal
     *  names both. */
    regionAsked?: string;
    /** Optional fields in `body` only because they are the vendor's own default, not the
     *  caller's ask (Browser Use solves CAPTCHAs unless told not to, Anchor records unless told
     *  not to): a deployment that does not serve one makes the browser without it. */
    soft?: OptionalNativeField[];
  },
): Promise<NativeBrowser & { cdp_url: string }> {
  try {
    return await createOnce(backend, body, opts);
  } catch (e) {
    if (e instanceof BrowserCompatError && opts.regionAsked && body.region && opts.regionAsked !== body.region
      && (e.code === 'region_not_enabled' || /region/.test(e.message))) {
      throw new BrowserCompatError(e.status, `region "${opts.regionAsked}" runs in Platinum region "${body.region}": ${e.message}`, { code: e.code, param: 'region', retryAfterS: e.retryAfterS });
    }
    throw e;
  }
}

async function createOnce(
  backend: BrowserBackend, body: NativeCreate,
  opts: { idempotencyKey?: string; fieldNames: FieldNames; beforeReleasePersist?: () => void; soft?: OptionalNativeField[] },
): Promise<NativeBrowser & { cdp_url: string }> {
  let asked: NativeCreate = body.persist && body.profile_id
    ? { ...body, metadata: { ...body.metadata, [BOOK.persist]: 'native' } }
    : body;
  // Each pass drops at least one field, so this ends within OPTIONAL_NATIVE_FIELDS passes.
  for (;;) {
    try {
      return await backend.create(asked, opts);
    } catch (e) {
      if (!(e instanceof NativeFieldUnsupported)) throw e;
      const soft = new Set(opts.soft ?? []);
      const other = e.fields.find((f) => f !== 'persist' && !soft.has(f));
      if (other) throw unsupported(opts.fieldNames[other] ?? other, NOT_YET[other]);
      const next: NativeCreate = { ...asked };
      for (const f of e.fields) if (soft.has(f)) delete next[f];
      if (e.fields.includes('persist') && next.persist) {
        opts.beforeReleasePersist?.();
        delete next.persist;
        next.metadata = { ...next.metadata, [BOOK.persist]: 'release' };
      }
      if (!e.fields.some((f) => next[f] === undefined && asked[f] !== undefined)) throw e;
      asked = next;
    }
  }
}

/** The profile a vendor session saves into, and who saves it: null when it saves nothing. */
export function persistOf(b: NativeBrowser): { profileId: string; by: 'native' | 'release' } | null {
  const profileId = b.profile_id ?? book(b, BOOK.profile);
  const by = book(b, BOOK.persist);
  if (!profileId || (by !== 'native' && by !== 'release')) return null;
  return { profileId, by };
}

/**
 * Ends a session: its browser is deleted. A session whose profile this layer saves is saved
 * first, while Chromium still runs; the delete happens whether or not the save worked (a stop
 * always happens), and a failed save is the answer's error, never dropped in silence.
 * Returns the browser as it reads after the delete.
 */
export async function releaseSession(backend: BrowserBackend, id: string): Promise<NativeBrowser> {
  const b = await backend.get(id);
  if (b.status === 'deleted') return b;
  const p = persistOf(b);
  let saveError: BrowserCompatError | null = null;
  if (p?.by === 'release') {
    if (b.status !== 'running') {
      saveError = new BrowserCompatError(409, `the browser is ${b.status}, so its profile could not be saved`, { code: 'browser_not_running' });
    } else {
      try { await backend.saveProfile(id, p.profileId); }
      catch (e) {
        if (!(e instanceof BrowserCompatError)) throw e;
        saveError = e;
      }
    }
  }
  await backend.delete(id);
  if (saveError) {
    throw new BrowserCompatError(502, `the session was released, but its profile ${p!.profileId} was not saved: ${saveError.message}`,
      { code: 'profile_save_failed' });
  }
  return backend.get(id);
}

/** Walks the native list (newest first) page by page, `keep`ing rows, until `want` are kept or
 *  `scanMax` rows were read. `after`: start after the row with this id (a cursor). */
export async function walkList(
  backend: BrowserBackend,
  opts: { metadata?: Record<string, string>; keep?: (b: NativeBrowser) => boolean; want: number; after?: string; scanMax?: number },
): Promise<{ rows: NativeBrowser[]; more: boolean; cursorFound: boolean }> {
  const PAGE = 200;
  const scanMax = opts.scanMax ?? 10_000;
  const rows: NativeBrowser[] = [];
  let seenCursor = !opts.after;
  let offset = 0;
  for (;;) {
    const page: ListPage<NativeBrowser> = await backend.list({ limit: PAGE, offset, metadata: opts.metadata });
    for (const r of page.rows) {
      if (!seenCursor) { if (r.id === opts.after) seenCursor = true; continue; }
      if (opts.keep && !opts.keep(r)) continue;
      if (rows.length === opts.want) return { rows, more: true, cursorFound: true };
      rows.push(r);
    }
    offset += page.rows.length;
    if (!page.has_more || !page.rows.length || offset >= scanMax) return { rows, more: false, cursorFound: seenCursor };
  }
}

/** The CDP URL a session hands out: the create's own, or one living as long as the session when
 *  that is longer than the create's hour. */
export async function connectUrlFor(backend: BrowserBackend, b: NativeBrowser & { cdp_url: string }, sessionSeconds: number): Promise<string> {
  if (sessionSeconds <= 3600) return b.cdp_url;
  return (await backend.cdpUrl(b.id, Math.min(sessionSeconds, 86400))).cdp_url;
}

/** Walks the native profile list (newest first) page by page, `keep`ing rows, until `want` are
 *  kept or `scanMax` rows were read. */
export async function walkProfiles(
  backend: BrowserBackend,
  opts: { metadata?: Record<string, string>; keep?: (p: NativeProfile) => boolean; want: number; scanMax?: number },
): Promise<{ rows: NativeProfile[]; more: boolean }> {
  const PAGE = 200;
  const scanMax = opts.scanMax ?? 10_000;
  const rows: NativeProfile[] = [];
  let offset = 0;
  for (;;) {
    const page: ListPage<NativeProfile> = await backend.listProfiles({ limit: PAGE, offset, metadata: opts.metadata });
    for (const r of page.rows) {
      if (opts.keep && !opts.keep(r)) continue;
      if (rows.length === opts.want) return { rows, more: true };
      rows.push(r);
    }
    offset += page.rows.length;
    if (!page.has_more || !page.rows.length || offset >= scanMax) return { rows, more: false };
  }
}

/** The profile with this native name (names are unique in an org), or null. */
export async function profileByName(backend: BrowserBackend, name: string): Promise<NativeProfile | null> {
  return (await walkProfiles(backend, { keep: (p) => p.name === name, want: 1 })).rows[0] ?? null;
}

/** A profile id the native API makes starts with this; anything else a vendor sends is a name. */
export const isProfileId = (v: string): boolean => /^bpf_[0-9A-Za-z]+$/.test(v);
/** A browser id the native API makes starts with this. */
export const isBrowserId = (v: string): boolean => /^brw_[0-9A-Za-z]+$/.test(v);

/** Every row a list keeps, for a vendor list that pages by number or sorts its own way:
 *  at most `scanMax` native rows are read. */
export async function allSessions(backend: BrowserBackend, opts: { metadata?: Record<string, string>; keep?: (b: NativeBrowser) => boolean }): Promise<NativeBrowser[]> {
  return (await walkList(backend, { ...opts, want: 10_000 })).rows;
}

/** One page of `rows` by number (1-based). */
export function pageOf<T>(rows: T[], page: number, size: number): T[] {
  return rows.slice((page - 1) * size, page * size);
}
