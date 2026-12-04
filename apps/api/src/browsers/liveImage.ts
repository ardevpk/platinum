// Live browser images (browsers.live_image, off by default everywhere). A live template is the
// headless template (image.ts BROWSER_TEMPLATE) derived with a capture env that names a class: its
// builder starts the CDP proxy and Chromium on the class's launch identity and is captured with
// both running (image.ts LIVE_SH), so a create resumes them instead of starting them. The guest
// decides at the restore whether that Chromium may serve the browser, and starts a fresh one when
// not; this module decides which creates are given a live template at all:
//
// - the create is in a class: headless, fingerprinted on the current headless template, and what
//   only Chromium's launch sets (the UA, --lang, --accept-lang, the proxy's switches) is the class's
//   byte for byte; no saved profile, restricted CDP, request signing, console events, custom proxy,
//   or managed proxy whose exit decides the fingerprint (liveEligible, liveClassOf). The default
//   fingerprint is in one (Linux, US: en-US). Everything else takes the regular template, as before.
// - the org has it on (config.ts browserLiveImageOn);
// - every ready host's CPU vendor is proven for the class's recipe: GenuineIntel by the Dev
//   measurement below, any other only once the giga check browsers.live_image_randomness has
//   recorded a pass there (browsers.live_image_rng_proof). Prod's hosts are AMD EPYC. The guest
//   checks its own vendor against the same list (LIVE_VENDORS_ENV), for a host that joins between;
// - a live template of the class's current recipe is ready, at most browsers.live_image_max_age_hours
//   old, and its image is on at least one ready host (the seed baker captures it on each; placement
//   puts a create on a host that holds it first, scheduler.ts): never one only a cold boot serves.
//
// The home region's leader keeps one per class (keepLiveTemplates): derived when missing, again
// LIVE_REBAKE_LEAD_MS before the newest ages out, and every live template that can no longer serve
// a create (too old, an older recipe, or the flag off everywhere) is deleted once no sandbox uses it.

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { and, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, templates } from '../db/schema';
import { K, browserLiveImageAnywhere, browserLiveImageOn, cfgJson, cfgNumber } from '../config';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { isHomeRegion } from '../cpRegion';
import {
  BROWSER_TEMPLATE, LAUNCH_FLAGS_ENV, LIVE_CLASS_ENV, LIVE_ENV, LIVE_MAX_AGE_ENV, LIVE_VENDORS_ENV, type BrowserKind,
} from './image';
import { fingerprintEnv, fingerprintFor } from './fingerprint';
import { launchFlags } from './proxy';

/** Every live template's name starts with this. None of the browser kinds' prefixes matches it
 *  (image.ts BROWSER_TEMPLATE_PREFIXES): a live template is never taken for a kind's previous one. */
export const LIVE_TEMPLATE_PREFIX = 'live-browser-';

/** The classes a live image is built for: the default fingerprint (Linux, US), on the managed proxy
 *  (its two switches) or on none. */
export const LIVE_CLASSES = ['us-en-managed', 'us-en-bare'] as const;
export type LiveClass = typeof LIVE_CLASSES[number];

/** What only Chromium's launch sets (image.ts FINGERPRINT_FLAGS, LAUNCH_FLAGS_ENV): a create belongs
 *  to a class when these are the class's, byte for byte. Screen, window and timezone are applied at
 *  the restore (guest/cdp-proxy.cjs liveApply, image.ts LIVE_ZONE). The guest compares the same four. */
export const LIVE_IDENTITY_KEYS = ['PT_BROWSER_UA', 'PT_BROWSER_LANG', 'PT_BROWSER_ACCEPT_LANG', LAUNCH_FLAGS_ENV] as const;

/** CPU vendors on which the live Chromium serves without a recorded proof: three clones on Dev
 *  (Intel Haswell) repeated no TLS random, tab id, getRandomValues, Math.random or randomUUID, with
 *  no process killed (2026-12-04, reports/Browser boot speed 2026-12-04.md section 6). BoringSSL
 *  mixes RDRAND into every draw on Intel only. */
export const PROVEN_VENDORS = ['GenuineIntel'] as const;

/** The next bake starts this long before the newest reaches its maximum age (or at half of it). */
export const LIVE_REBAKE_LEAD_MS = 60 * 60_000;
/** How long the hosts' CPU vendors are read once for. */
const FLEET_CACHE_MS = 60_000;

/** The class's builder env besides PT_BROWSER_CAPTURE: its name and its launch identity, with a
 *  common screen and window that the restore replaces with the browser's. */
export function liveClassEnv(cls: LiveClass): Record<string, string> {
  const fp = fingerprintFor('live-image', { country: 'US' }), env = fingerprintEnv(fp);
  const managed = cls === 'us-en-managed' ? launchFlags(null, 'managed').join(' ') : '';
  return {
    [LIVE_CLASS_ENV]: cls,
    PT_BROWSER_UA: env.PT_BROWSER_UA, PT_BROWSER_LANG: env.PT_BROWSER_LANG, PT_BROWSER_ACCEPT_LANG: env.PT_BROWSER_ACCEPT_LANG,
    ...(managed ? { [LAUNCH_FLAGS_ENV]: managed } : {}),
    PT_BROWSER_SCREEN: `{0,0 1920x1080 workAreaTop=${fp.workArea.top} workAreaBottom=${fp.workArea.bottom}}`,
    PT_BROWSER_WINDOW: `1920,${1080 - fp.workArea.top - fp.workArea.bottom}`,
    PT_BROWSER_WINDOW_POS: `0,${fp.workArea.top}`,
  };
}

/** Everything a live template is made of: the headless template it is derived from (its name
 *  carries the image pin and that recipe, guest code included) and the capture env. */
export function liveRecipe(cls: LiveClass): { parent: string; capture_env: Record<string, string> } {
  return { parent: BROWSER_TEMPLATE, capture_env: { PT_BROWSER_CAPTURE: '1', ...liveClassEnv(cls) } };
}
/** The class's recipe, by hash: a proof (browsers.live_image_rng_proof) is for one recipe. */
export const liveRecipeId = (cls: LiveClass): string =>
  `${cls}-${createHash('sha256').update(JSON.stringify(liveRecipe(cls))).digest('hex').slice(0, 8)}`;
/** A bake's template: the recipe, then the bake time (UTC, to the minute), which it carries. */
export function liveTemplateName(cls: LiveClass, bakedAt: Date): string {
  return `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-${bakedAt.toISOString().slice(0, 16).replace(/[-T:]/g, '')}`;
}

/** The class a create's env is in, or null: its launch identity is a class's byte for byte. */
export function liveClassOf(env: Record<string, string | undefined>): LiveClass | null {
  for (const cls of LIVE_CLASSES) {
    const c = liveClassEnv(cls);
    if (LIVE_IDENTITY_KEYS.every((k) => (env[k] ?? '') === (c[k] ?? ''))) return cls;
  }
  return null;
}

/** Whether a create may be given a live template at all, by what it asked for (the header). */
export function liveEligible(x: {
  kind: BrowserKind; current: boolean; fingerprinted: boolean; profile: boolean; restricted: boolean;
  webBotAuth: boolean; consoleEvents: boolean; proxy: 'managed' | 'custom' | null; quickProxy: boolean;
}): boolean {
  return x.kind === 'headless' && x.current && x.fingerprinted && !x.profile && !x.restricted && !x.webBotAuth
    && !x.consoleEvents && (x.proxy === null || (x.proxy === 'managed' && x.quickProxy));
}

/** /proc/cpuinfo's vendor_id for a host's CPU model (hosts.metadata.cpuModel); null when unknown. */
export function vendorOfCpuModel(model: unknown): string | null {
  if (typeof model !== 'string') return null;
  if (/\bAMD\b|EPYC|Ryzen/i.test(model)) return 'AuthenticAMD';
  if (/\bIntel\b|Xeon/i.test(model)) return 'GenuineIntel';
  return null;
}

type Proof = Record<string, Record<string, { at?: string; clones?: number } | undefined> | undefined>;
/** The vendors a recipe's live Chromium may serve on: PROVEN_VENDORS and every vendor the
 *  randomness check passed on for this recipe. */
export function provenVendors(proof: unknown, recipeId: string): string[] {
  const p = (proof && typeof proof === 'object' ? proof : {}) as Proof;
  const recorded = Object.entries(p).filter(([, r]) => r && typeof r === 'object' && r[recipeId]).map(([v]) => v);
  return [...new Set<string>([...PROVEN_VENDORS, ...recorded])];
}

/** The template a create of this class uses, of the live templates given: the newest ready one of
 *  the class's current recipe, at most maxAgeMs old, whose image a ready host holds (`baked`); null
 *  when none is. A new bake is used from its first host's capture on (a cold boot of a live
 *  template is a regular start, 6-7 s, so one that no host holds never serves). */
export function pickLiveTemplate(
  rows: { id: string; name: string; state: string; createdAt: Date; baked: boolean }[], cls: LiveClass, now: number, maxAgeMs: number,
): { id: string; name: string; createdAt: Date } | null {
  const prefix = `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-`;
  const fit = rows.filter((r) => r.state === 'ready' && r.baked && r.name.startsWith(prefix) && now - r.createdAt.getTime() <= maxAgeMs)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return fit[0] ?? null;
}

const maxAgeMs = () => Math.max(1, cfgNumber(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS) || 24) * 3_600_000;

let fleet: { at: number; vendors: (string | null)[] } | null = null;
/** The CPU vendor of every ready host this control plane places on (null: not known). */
async function fleetVendors(): Promise<(string | null)[]> {
  if (fleet && Date.now() - fleet.at < FLEET_CACHE_MS) return fleet.vendors;
  const rows = await db.select({ metadata: hosts.metadata }).from(hosts).where(eq(hosts.state, 'ready'));
  fleet = { at: Date.now(), vendors: rows.map((r) => vendorOfCpuModel((r.metadata as { cpuModel?: unknown } | null)?.cpuModel)) };
  return fleet.vendors;
}
/** Tests: the hosts' vendors; null reads them again. */
export function __setFleetVendorsForTest(v: (string | null)[] | null): void { fleet = v ? { at: Number.MAX_SAFE_INTEGER / 2, vendors: v } : null; }

/**
 * The live template a create uses and the env it adds, or null for the regular template. `env` is
 * the create's (fingerprint and launch flags included); `eligible` is liveEligible's answer. Never
 * throws: a failed read is the regular template. With the flag off for the org, nothing is read.
 */
export async function liveTemplateFor(orgId: string, env: Record<string, string>, eligible: boolean):
  Promise<{ id: string; name: string; env: Record<string, string> } | null> {
  if (!eligible || !browserLiveImageOn(orgId)) return null;
  const cls = liveClassOf(env);
  if (!cls) return null;
  try {
    const vendors = provenVendors(cfgJson(K.BROWSERS_LIVE_IMAGE_RNG_PROOF), liveRecipeId(cls));
    const hostVendors = await fleetVendors();
    if (!hostVendors.length || hostVendors.some((v) => !v || !vendors.includes(v))) return null;
    const age = maxAgeMs();
    // Whether a ready host holds the template's image: its heartbeat lists the snapshot the seed
    // baker captured (seedBaker.ts stateful-<id>). The column is named with its table: in a select
    // list drizzle writes it bare, which inside this subquery would be the host's id.
    const baked = sql<boolean>`EXISTS (SELECT 1 FROM ${hosts} h, jsonb_array_elements(COALESCE(h.metadata->'snapshotTemplates', '[]'::jsonb)) s
      WHERE h.state = 'ready' AND s->>'name' = 'stateful-' || ${sql.raw('"templates"."id"')})`;
    const rows = await db.select({ id: templates.id, name: templates.name, state: templates.state, createdAt: templates.createdAt, baked })
      .from(templates).where(and(isNull(templates.orgId), eq(templates.state, 'ready'),
        like(templates.name, `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-%`)))
      .orderBy(desc(templates.createdAt)).limit(8);
    const t = pickLiveTemplate(rows, cls, Date.now(), age);
    if (!t) return null;
    return { id: t.id, name: t.name, env: {
      [LIVE_ENV]: '1', [LIVE_VENDORS_ENV]: vendors.join(','), [LIVE_MAX_AGE_ENV]: String(Math.floor(age / 1000)),
    } };
  } catch (e) {
    console.warn(`[browsers] live image lookup failed; the regular template: ${(e as Error).message}`);
    return null;
  }
}

// ── the keeper ──────────────────────────────────────────────────────────────

/** One call of the real templates route, in-process, as `auth` (an admin). */
async function templatesRoute(auth: AuthCtx, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const { templatesRoute: route } = await import('../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', route);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const adminAuth = async (as?: AuthCtx): Promise<AuthCtx> =>
  ({ ...(as ?? { apiKeyId: null }), orgId: as?.orgId || await getAdminOrgId(), role: 'admin' });

/** The current headless template, ready: every live template is derived from it. */
async function parentTemplate(): Promise<{ id: string } | null> {
  const [t] = await db.select({ id: templates.id }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.name, BROWSER_TEMPLATE), eq(templates.state, 'ready')))
    .orderBy(desc(templates.createdAt)).limit(1);
  return t ?? null;
}

/** A new bake of the class (POST /v1/templates/:parent/derive, global). */
export async function bakeLiveTemplate(cls: LiveClass, as?: AuthCtx): Promise<{ status: number; body: any }> {
  const parent = await parentTemplate();
  if (!parent) return { status: 409, body: { error: `the headless template ${BROWSER_TEMPLATE} is not ready`, code: 'browser_template_unavailable' } };
  const name = liveTemplateName(cls, new Date());
  const r = await templatesRoute(await adminAuth(as), 'POST', `/${parent.id}/derive`, { global: true, name, capture_env: liveRecipe(cls).capture_env });
  if (r.status < 400) console.log(`[browsers] live template ${name} baked from ${BROWSER_TEMPLATE}`);
  return r;
}

/** The operator path (POST /v1/browsers/template {"live": class}): the class's newest live template
 *  of the current recipe, baked now when there is none, whatever the flag. */
export async function liveTemplateNow(cls: LiveClass, as?: AuthCtx): Promise<{ status: number; body: any }> {
  const [t] = await db.select({ id: templates.id, name: templates.name, state: templates.state, createdAt: templates.createdAt }).from(templates)
    .where(and(isNull(templates.orgId), inArray(templates.state, ['ready', 'building']), like(templates.name, `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-%`)))
    .orderBy(desc(templates.createdAt)).limit(1);
  if (t) return { status: 200, body: { id: t.id, name: t.name, state: t.state, created_at: t.createdAt.toISOString(), recipe: liveRecipeId(cls) } };
  const r = await bakeLiveTemplate(cls, as);
  return r.status < 400 ? { status: 201, body: { ...r.body, recipe: liveRecipeId(cls) } } : r;
}

/**
 * One pass of the home region's keeper (service.ts ensureBrowserTemplates): while any org has live
 * images on, each class has a live template of its current recipe that is young enough, baked
 * again LIVE_REBAKE_LEAD_MS (at most half the maximum age) before the newest ages out; every live
 * template that can no longer serve a create is deleted, which the templates route refuses while
 * a sandbox uses it (retried on the next pass). Off everywhere: only the deletes.
 */
export async function keepLiveTemplates(as?: AuthCtx): Promise<void> {
  if (!isHomeRegion()) return;
  const on = browserLiveImageAnywhere();
  const rows = await db.select({ id: templates.id, name: templates.name, state: templates.state, createdAt: templates.createdAt })
    .from(templates).where(and(isNull(templates.orgId), inArray(templates.state, ['ready', 'building']), like(templates.name, `${LIVE_TEMPLATE_PREFIX}%`)));
  if (!on && !rows.length) return;
  const now = Date.now(), age = maxAgeMs(), lead = Math.min(LIVE_REBAKE_LEAD_MS, age / 2);
  const keep = new Set<string>();
  if (on) {
    for (const cls of LIVE_CLASSES) {
      const mine = rows.filter((r) => r.name.startsWith(`${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-`))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      // The newest serves (or will, once a host holds it) and the one before it until it ages out.
      for (const r of mine) if (now - r.createdAt.getTime() <= age) keep.add(r.id);
      if (!mine[0] || now - mine[0].createdAt.getTime() >= age - lead) {
        const r = await bakeLiveTemplate(cls, as).catch((e) => ({ status: 500, body: { error: (e as Error).message } }));
        if (r.status >= 400) console.warn(`[browsers] live template ${cls}: bake refused (${r.status}: ${String(r.body?.error ?? '').slice(0, 200)})`);
      }
    }
  }
  const auth = rows.some((r) => !keep.has(r.id)) ? await adminAuth(as) : null;
  for (const r of rows) {
    if (keep.has(r.id) || r.state !== 'ready') continue;
    const d = await templatesRoute(auth!, 'DELETE', `/${r.id}`).catch((e) => ({ status: 500, body: { error: (e as Error).message } }));
    if (d.status < 400) console.log(`[browsers] live template ${r.name} retired`);
    else if (d.status !== 409) console.warn(`[browsers] live template ${r.name}: delete refused (${d.status}: ${String(d.body?.error ?? '').slice(0, 200)})`);
  }
}
