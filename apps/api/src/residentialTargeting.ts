// Residential exit targeting beyond the country: a state (ISO 3166-2), a city,
// an ASN, and the mobile pool. What a caller may ask for, how each provider
// spells it, which provider can serve which combination, and how a looked-up
// exit is compared with what was asked.
//
// ── The request ─────────────────────────────────────────────────────────────
// network.residential_proxy (api/network.ts) and a managed browser proxy
// (browsers/proxy.ts) take, beside `country`:
//   state    ISO 3166-2, e.g. "US-CA" (or "CA" with country "US"). Its country
//            prefix must be the country asked for; with no country, the prefix is
//            the country. Checked against the full list for US, CA and AU (the
//            tables below), by format elsewhere.
//   city     A city name, e.g. "New York". Needs a country. Whitespace is
//            collapsed; letters, marks, digits, space, ' - . only.
//   asn      An autonomous system number, 1..4294967295 ("AS7018" or 7018).
//   network  "residential" (the default) or "mobile": exits on mobile carriers.
// A request is stored with only the fields it set, so a policy without
// targeting reads, keys and serializes exactly as before.
//
// ── Providers ───────────────────────────────────────────────────────────────
// Each provider documents its own grammar and its own limits (read 2026-12-04):
//
//   iproyal     password `_country-us_state-iowa_city-berlin`
//               (https://docs.iproyal.com/proxies/residential/proxy/location.md).
//               State is US only and takes the state's NAME; city needs a
//               country. No ASN targeting (its `_isp-` filter is by ISP name,
//               chained to a city, and needs a verified $1,000 account). Its
//               mobile proxies are a separate product (dedicated ports), not a
//               filter on the residential pool. State and city together are not
//               documented, so not sent.
//   brightdata  username `-country-us-state-ny-city-newyork-asn-56386`
//               (https://docs.brightdata.com/api-reference/proxy/geolocation-targeting,
//               https://docs.brightdata.com/proxy-networks/config-options). State
//               is the ISO 3166-2 subdivision, lowercase; city lowercase with no
//               spaces; ASN on residential zones. Mobile is not an option of a
//               residential zone (no mobile network in the current docs). ASN with
//               a state or city is not documented, so not sent.
//   massive     username `-country-US-subdivision-NY-city-New%20York-asn-7018-type-mobile`
//               (https://docs.joinmassive.com/residential/geotargeting.md,
//               .../asn-type-targeting.md, .../device-type-targeting.md). City is
//               the GeoNames English name, case sensitive, with spaces and
//               punctuation percent-encoded; subdivision and city are both matched
//               strictly; ASN "0-65536"; `-type-mobile` combines with everything.
//
// A combination no configured provider serves is refused before anything is
// made (400 residential_targeting_unsupported), and a grant never goes to a
// provider that cannot serve its session's targeting: targeting is never dropped
// on the way to a provider. A provider that silently ignored a filter would hand
// out an exit the caller did not ask for, which is the failure this refuses.
//
// ── Checking the exit ───────────────────────────────────────────────────────
// The country is what the browser's exit check verifies (browsers/proxy.ts).
// City and state are best effort: the provider places its exits with its own
// geo database, the lookup through the exit (ipinfo.io) with another, and the
// two disagree more often at city level than at country level. So a managed
// browser reports what the lookup saw (exit_city, exit_region) and whether it
// matched (exit_in_target), and is not refused over a city or a state.
//
// Pure on purpose, like residentialProxy.ts: no config, no db (api/network.ts
// imports it, and network.ts is imported under db mocks).

import { ISO_COUNTRY_CODES, isoCountryProblem } from './isoCountry';

export type ResidentialNetwork = 'residential' | 'mobile';

/** One residential session's targeting, normalized. Only set fields are present. */
export interface ResidentialTarget {
  /** ISO 3166-1 alpha-2, lowercase. null = any country. */
  country: string | null;
  /** ISO 3166-2, upper case, e.g. US-CA. */
  state?: string;
  /** The city as asked, whitespace collapsed, e.g. "New York". */
  city?: string;
  /** Autonomous system number. */
  asn?: number;
  /** Only 'mobile' is stored; residential is the default and is left out. */
  network?: 'mobile';
}

/** What a caller sends (either surface), before normalization. */
export interface ResidentialTargetInput {
  country?: string | null;
  state?: string | null;
  city?: string | null;
  asn?: number | string | null;
  network?: ResidentialNetwork | null;
}

/** A targeting field that is malformed: answered 400 with the message. */
export class ResidentialTargetInvalid extends Error {}

// ── Subdivision tables ──────────────────────────────────────────────────────
// ISO 3166-2 code -> [English name, the IANA zone most of its people live in].
// Countries with more than one zone, where a state says which; a state elsewhere
// is checked by format and takes its country's zone.

const US: Record<string, [string, string]> = {
  AL: ['Alabama', 'America/Chicago'], AK: ['Alaska', 'America/Anchorage'], AZ: ['Arizona', 'America/Phoenix'],
  AR: ['Arkansas', 'America/Chicago'], CA: ['California', 'America/Los_Angeles'], CO: ['Colorado', 'America/Denver'],
  CT: ['Connecticut', 'America/New_York'], DE: ['Delaware', 'America/New_York'], DC: ['District of Columbia', 'America/New_York'],
  FL: ['Florida', 'America/New_York'], GA: ['Georgia', 'America/New_York'], HI: ['Hawaii', 'Pacific/Honolulu'],
  ID: ['Idaho', 'America/Boise'], IL: ['Illinois', 'America/Chicago'], IN: ['Indiana', 'America/Indiana/Indianapolis'],
  IA: ['Iowa', 'America/Chicago'], KS: ['Kansas', 'America/Chicago'], KY: ['Kentucky', 'America/New_York'],
  LA: ['Louisiana', 'America/Chicago'], ME: ['Maine', 'America/New_York'], MD: ['Maryland', 'America/New_York'],
  MA: ['Massachusetts', 'America/New_York'], MI: ['Michigan', 'America/Detroit'], MN: ['Minnesota', 'America/Chicago'],
  MS: ['Mississippi', 'America/Chicago'], MO: ['Missouri', 'America/Chicago'], MT: ['Montana', 'America/Denver'],
  NE: ['Nebraska', 'America/Chicago'], NV: ['Nevada', 'America/Los_Angeles'], NH: ['New Hampshire', 'America/New_York'],
  NJ: ['New Jersey', 'America/New_York'], NM: ['New Mexico', 'America/Denver'], NY: ['New York', 'America/New_York'],
  NC: ['North Carolina', 'America/New_York'], ND: ['North Dakota', 'America/Chicago'], OH: ['Ohio', 'America/New_York'],
  OK: ['Oklahoma', 'America/Chicago'], OR: ['Oregon', 'America/Los_Angeles'], PA: ['Pennsylvania', 'America/New_York'],
  RI: ['Rhode Island', 'America/New_York'], SC: ['South Carolina', 'America/New_York'], SD: ['South Dakota', 'America/Chicago'],
  TN: ['Tennessee', 'America/Chicago'], TX: ['Texas', 'America/Chicago'], UT: ['Utah', 'America/Denver'],
  VT: ['Vermont', 'America/New_York'], VA: ['Virginia', 'America/New_York'], WA: ['Washington', 'America/Los_Angeles'],
  WV: ['West Virginia', 'America/New_York'], WI: ['Wisconsin', 'America/Chicago'], WY: ['Wyoming', 'America/Denver'],
};
const CA: Record<string, [string, string]> = {
  AB: ['Alberta', 'America/Edmonton'], BC: ['British Columbia', 'America/Vancouver'], MB: ['Manitoba', 'America/Winnipeg'],
  NB: ['New Brunswick', 'America/Moncton'], NL: ['Newfoundland and Labrador', 'America/St_Johns'], NS: ['Nova Scotia', 'America/Halifax'],
  NT: ['Northwest Territories', 'America/Yellowknife'], NU: ['Nunavut', 'America/Iqaluit'], ON: ['Ontario', 'America/Toronto'],
  PE: ['Prince Edward Island', 'America/Halifax'], QC: ['Quebec', 'America/Toronto'], SK: ['Saskatchewan', 'America/Regina'],
  YT: ['Yukon', 'America/Whitehorse'],
};
const AU: Record<string, [string, string]> = {
  ACT: ['Australian Capital Territory', 'Australia/Sydney'], NSW: ['New South Wales', 'Australia/Sydney'],
  NT: ['Northern Territory', 'Australia/Darwin'], QLD: ['Queensland', 'Australia/Brisbane'], SA: ['South Australia', 'Australia/Adelaide'],
  TAS: ['Tasmania', 'Australia/Hobart'], VIC: ['Victoria', 'Australia/Melbourne'], WA: ['Western Australia', 'Australia/Perth'],
};
const SUBDIVISIONS: Readonly<Record<string, Record<string, [string, string]>>> = { US, CA, AU };
/** US territories have country codes of their own, which every provider targets as a country. */
const US_TERRITORIES: Readonly<Record<string, string>> = { AS: 'AS', GU: 'GU', MP: 'MP', PR: 'PR', UM: 'UM', VI: 'VI' };

/** The subdivision's English name and main zone, when a table knows it. */
export function subdivisionOf(state: string): { name: string; zone: string } | null {
  const [cc, sub] = state.split('-');
  const row = SUBDIVISIONS[cc ?? '']?.[sub ?? ''];
  return row ? { name: row[0], zone: row[1] } : null;
}

// ── Normalization ───────────────────────────────────────────────────────────

const STATE_RE = /^([A-Za-z]{2})-([A-Za-z0-9]{1,3})$/;
const SUB_RE = /^[A-Za-z0-9]{1,3}$/;
const CITY_RE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '.-]*$/u;
export const CITY_MAX = 64;
const ASN_MAX = 4_294_967_295;

function normalizeState(raw: string, country: string | null): { state: string; country: string } {
  const s = raw.trim();
  let cc: string, sub: string;
  const full = STATE_RE.exec(s);
  if (full) { cc = full[1]!.toUpperCase(); sub = full[2]!.toUpperCase(); }
  else if (SUB_RE.test(s) && country) { cc = country.toUpperCase(); sub = s.toUpperCase(); }
  else {
    throw new ResidentialTargetInvalid(`state must be an ISO 3166-2 subdivision code such as "US-CA"${country ? ` (or "CA" with country ${country.toUpperCase()})` : ''}; got ${JSON.stringify(raw)}`);
  }
  if (!ISO_COUNTRY_CODES.has(cc)) throw new ResidentialTargetInvalid(`state ${JSON.stringify(raw)}: ${cc} is not an ISO 3166-1 country code`);
  if (country && country.toUpperCase() !== cc) {
    throw new ResidentialTargetInvalid(`state ${cc}-${sub} is not in country ${country.toUpperCase()}`);
  }
  if (cc === 'US' && Object.hasOwn(US_TERRITORIES, sub)) {
    throw new ResidentialTargetInvalid(`state US-${sub}: a US territory is a country of its own here; ask for country ${US_TERRITORIES[sub]}`);
  }
  const table = SUBDIVISIONS[cc];
  if (table && !Object.hasOwn(table, sub)) {
    throw new ResidentialTargetInvalid(`state ${cc}-${sub} is not an ISO 3166-2 subdivision of ${cc} (one of ${Object.keys(table).map((k) => `${cc}-${k}`).slice(0, 6).join(', ')}, ...)`);
  }
  return { state: `${cc}-${sub}`, country: cc.toLowerCase() };
}

/** A city name, whitespace collapsed and NFC; the typographic apostrophe is the plain one. */
export function normalizeCity(raw: string): string {
  const c = raw.normalize('NFC').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
  if (!c) throw new ResidentialTargetInvalid('city is empty');
  if (c.length > CITY_MAX) throw new ResidentialTargetInvalid(`city is at most ${CITY_MAX} characters`);
  if (!CITY_RE.test(c)) throw new ResidentialTargetInvalid(`city ${JSON.stringify(raw)}: letters, digits, spaces and ' - . only, e.g. "New York"`);
  return c;
}

function normalizeAsn(raw: number | string): number {
  const s = typeof raw === 'number' ? String(raw) : raw.trim().replace(/^AS/i, '');
  const n = /^[0-9]{1,10}$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > ASN_MAX) {
    throw new ResidentialTargetInvalid(`asn must be an autonomous system number from 1 to ${ASN_MAX}, e.g. 7018 or "AS7018"; got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * The normalized target of a request. `country` is checked by the caller's own
 * rules first (both surfaces already refuse a non-ISO country); a state with no
 * country gives the country. Throws ResidentialTargetInvalid.
 */
export function normalizeTarget(input: ResidentialTargetInput): ResidentialTarget {
  let country = input.country?.trim().toLowerCase() || null;
  if (country) {
    const why = /^[a-z]{2}$/.test(country) ? isoCountryProblem(country) : 'an ISO 3166-1 alpha-2 country code, e.g. US';
    if (why) throw new ResidentialTargetInvalid(`country: ${why}`);
  }
  const out: ResidentialTarget = { country };
  if (input.state != null && input.state !== '') {
    const s = normalizeState(input.state, country);
    out.state = s.state;
    out.country = country = s.country;
  }
  if (input.city != null && input.city !== '') {
    if (!country) throw new ResidentialTargetInvalid('city needs a country (or a state): a city name alone names places in many countries');
    out.city = normalizeCity(input.city);
  }
  if (input.asn != null && input.asn !== '') out.asn = normalizeAsn(input.asn);
  if (input.network != null) {
    if (input.network !== 'residential' && input.network !== 'mobile') {
      throw new ResidentialTargetInvalid(`network must be "residential" or "mobile"; got ${JSON.stringify(input.network)}`);
    }
    if (input.network === 'mobile') out.network = 'mobile';
  }
  return out;
}

/** The target has more than a country: a state, city, ASN or the mobile pool. */
export function hasTargeting(t: ResidentialTarget | null | undefined): boolean {
  return !!t && (!!t.state || !!t.city || t.asn != null || t.network === 'mobile');
}

/** A stored residential policy's target. Reads only well-formed fields, so a row
 *  written before targeting (country only) is that country, nothing else. */
export function targetOf(r: { country?: unknown; state?: unknown; city?: unknown; asn?: unknown; network?: unknown } | null | undefined): ResidentialTarget {
  const country = typeof r?.country === 'string' && /^[a-z]{2}$/.test(r.country) ? r.country : null;
  const t: ResidentialTarget = { country };
  if (typeof r?.state === 'string' && STATE_RE.test(r.state)) t.state = r.state;
  if (typeof r?.city === 'string' && r.city && r.city.length <= CITY_MAX) t.city = r.city;
  if (typeof r?.asn === 'number' && Number.isSafeInteger(r.asn) && r.asn > 0 && r.asn <= ASN_MAX) t.asn = r.asn;
  if (r?.network === 'mobile') t.network = 'mobile';
  return t;
}

/** The set fields only, for a stored policy or a view: `{}` when there is no targeting. */
export function targetFields(t: ResidentialTarget): { state?: string; city?: string; asn?: number; network?: 'mobile' } {
  return {
    ...(t.state ? { state: t.state } : {}),
    ...(t.city ? { city: t.city } : {}),
    ...(t.asn != null ? { asn: t.asn } : {}),
    ...(t.network === 'mobile' ? { network: 'mobile' as const } : {}),
  };
}

// ── The session key ─────────────────────────────────────────────────────────

/**
 * A targeted session's key: the untargeted key (residentialProxy.ts
 * residentialSessionKey) hashed again with the targeting. A provider keeps one
 * exit per key, so a profile used with another city or the mobile pool must not
 * ask for the exit its other sessions have. With no targeting the key is
 * returned unchanged, so every existing session keeps its exit.
 */
export function targetedSessionKey(key: string, t: ResidentialTarget | null | undefined, hash: (s: string) => string): string {
  if (!t || !hasTargeting(t)) return key;
  const seed = JSON.stringify([key, t.state ?? '', t.city ? citySlug(t.city) : '', t.asn ?? 0, t.network ?? 'residential']);
  return hash(`pt-resi-target:${seed}`).slice(0, 16);
}

// ── Provider grammar ────────────────────────────────────────────────────────

/** Lowercase ASCII letters and digits only: São Paulo -> saopaulo, New York -> newyork. */
export function citySlug(city: string): string {
  return city.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Every character but an ASCII letter or digit percent-encoded (Massive: "spaces and
 *  punctuation must be URL-encoded"; `-` too, since `-` separates its options). */
const pctAll = (s: string) => [...Buffer.from(s, 'utf8')].map((b) => (
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`
)).join('');

/** Massive matches the city case-sensitively against the GeoNames English name. A name
 *  sent all in lowercase is capitalized after each space and hyphen ("new york" -> "New
 *  York"); one with any capital is sent as written ("Frankfurt am Main", "Coeur d'Alene"). */
export function massiveCity(city: string): string {
  const named = city === city.toLowerCase() ? city.replace(/(^|[ -])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase()) : city;
  return pctAll(named);
}

export interface ProviderTargeting {
  /** Why this provider cannot serve `t`, or null when it can. */
  problem: (t: ResidentialTarget) => string | null;
  /** The provider's targeting options for `t`, in its own grammar, country included. */
  options: (t: ResidentialTarget) => string;
}

const sub = (state: string) => state.split('-')[1]!;

export const PROVIDER_TARGETING: Readonly<Record<string, ProviderTargeting>> = {
  iproyal: {
    problem: (t) => {
      if (t.network === 'mobile') return 'no mobile pool';
      if (t.asn != null) return 'no ASN targeting';
      if (t.state && !t.state.startsWith('US-')) return 'states in the US only';
      if (t.state && t.city) return 'a city or a US state, not both';
      return null;
    },
    options: (t) => (t.country ? `_country-${t.country}` : '')
      + (t.state ? `_state-${citySlug(subdivisionOf(t.state)!.name)}` : '')
      + (t.city ? `_city-${citySlug(t.city)}` : ''),
  },
  brightdata: {
    problem: (t) => {
      if (t.network === 'mobile') return 'no mobile pool on a residential zone';
      if (t.asn != null && (t.state || t.city)) return 'an ASN, or a state or city, not both';
      if (t.city && !citySlug(t.city)) return 'a city name with ASCII letters';
      return null;
    },
    options: (t) => (t.country ? `-country-${t.country}` : '')
      + (t.state ? `-state-${sub(t.state).toLowerCase()}` : '')
      + (t.city ? `-city-${citySlug(t.city)}` : '')
      + (t.asn != null ? `-asn-${t.asn}` : ''),
  },
  massive: {
    problem: (t) => {
      if (t.asn != null && t.asn > 65_536) return 'ASNs up to 65536';
      return null;
    },
    options: (t) => (t.country ? `-country-${t.country.toUpperCase()}` : '')
      + (t.state ? `-subdivision-${sub(t.state)}` : '')
      + (t.city ? `-city-${massiveCity(t.city)}` : '')
      + (t.asn != null ? `-asn-${t.asn}` : '')
      + (t.network === 'mobile' ? '-type-mobile' : ''),
  },
};

/** Why `provider` cannot serve `t` (null: it can). A provider this file does not know
 *  serves no targeting beyond the country. */
export function providerTargetingProblem(provider: string, t: ResidentialTarget | null | undefined): string | null {
  if (!t || !hasTargeting(t)) return null;
  const p = Object.hasOwn(PROVIDER_TARGETING, provider) ? PROVIDER_TARGETING[provider]! : null;
  return p ? p.problem(t) : 'no targeting beyond the country';
}

/** What `t` asks for, in words: `state US-CA, city "Los Angeles", the mobile pool`. */
export function describeTarget(t: ResidentialTarget): string {
  return [
    t.country && !t.state ? `country ${t.country.toUpperCase()}` : null,
    t.state ? `state ${t.state}` : null,
    t.city ? `city ${JSON.stringify(t.city)}` : null,
    t.asn != null ? `ASN ${t.asn}` : null,
    t.network === 'mobile' ? 'the mobile pool' : null,
  ].filter(Boolean).join(', ');
}

/**
 * Why none of `providers` (the configured ones, in order) can serve `t`, as the
 * 400 says it; null when one can, or when nothing is configured (the caller's
 * residential_proxy_unavailable says that).
 */
export function targetingRefusal(providers: readonly string[], t: ResidentialTarget): string | null {
  if (!hasTargeting(t) || !providers.length) return null;
  const why = providers.map((n) => [n, providerTargetingProblem(n, t)] as const);
  if (why.some(([, w]) => w === null)) return null;
  return `no residential provider on this deployment can target ${describeTarget(t)} (${why.map(([n, w]) => `${n}: ${w}`).join('; ')})`;
}

// ── The exit ────────────────────────────────────────────────────────────────

/** The zone a target's state is in, when the subdivision tables know it. */
export function targetZone(t: { state?: string | null } | null | undefined): string | null {
  return t?.state ? subdivisionOf(t.state)?.zone ?? null : null;
}

/** What a lookup through the exit placed it in. */
export interface ExitPlace { city: string | null; region: string | null }

const placeKey = (s: string) => citySlug(s);

/**
 * Whether the exit a lookup placed is in the target's state and city: true when
 * every asked field matched, false when one did not, null when nothing beyond the
 * country was asked or the lookup did not say (or a state's name is not in the
 * tables). A city matches when one normalized name starts with the other
 * ("New York" and "New York City"). Best effort, never a refusal (see the top).
 */
export function exitInTarget(t: ResidentialTarget, place: ExitPlace | null | undefined): boolean | null {
  const checks: Array<boolean | null> = [];
  if (t.city) {
    const want = placeKey(t.city), got = place?.city ? placeKey(place.city) : '';
    checks.push(got ? (got.startsWith(want) || want.startsWith(got)) : null);
  }
  if (t.state) {
    const name = subdivisionOf(t.state)?.name;
    const got = place?.region ? placeKey(place.region) : '';
    checks.push(got && name ? got === placeKey(name) || got === placeKey(sub(t.state)) : null);
  }
  if (checks.includes(false)) return false;
  if (!checks.length || checks.includes(null)) return null;
  return true;
}
