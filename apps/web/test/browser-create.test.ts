// The New browser panel (app/dashboard/BrowsersTab.tsx NewBrowserPanel) and its body
// builder (app/dashboard/browser-create.ts): every POST /v1/browsers option, alone and
// together, the checks that refuse a form before the API would, and the copied curl command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_FORM, IDLE_MAX, PLATFORMS, PROXY_COUNTRIES, PROXY_STATES, SUPPORTED_COUNTRIES, PASSWORD_ENV, countriesByName, countryLabel,
  buildCreateBody, curlFor, fieldCount, residentialNote, startSeconds, type CreateForm,
} from '../app/dashboard/browser-create';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
// The org may target (me.features.residentialTargetingEnabled) unless a test says otherwise.
const body = (form: Partial<CreateForm>, targeting = true) => {
  const out = buildCreateBody(form, { targeting });
  assert.equal(out.error, undefined, `unexpected refusal: ${out.error}`);
  return out.body!;
};
const refused = (form: Partial<CreateForm>, field: keyof CreateForm, says: RegExp) => {
  const out = buildCreateBody(form, { targeting: true });
  assert.equal(out.body, undefined, `expected a refusal for ${JSON.stringify(form)}`);
  assert.equal(out.field, field);
  assert.match(out.error!, says);
};

// Every option set, the way a user who opened every section would leave the panel.
const FULL: Partial<CreateForm> = {
  name: 'checkout-bot', profileId: 'bpf_01', display: 'headful',
  network: 'custom', proxyServer: 'socks5://proxy.example.com:1080', proxyUsername: 'me', proxyPassword: 's3cret', proxyCountry: 'de',
  identity: 'custom', fpCountry: 'DE', fpTimezone: 'Europe/Berlin', fpLocale: 'de-DE', fpPlatform: 'windows',
  region: 'eu-west', idle: '15', webBotAuth: true,
};

test('a form left at its defaults asks for nothing: the body is {}', () => {
  assert.deepEqual(body({}), {});
  assert.deepEqual(body({ ...DEFAULT_FORM }), {});
  // Blank text and whitespace are "not set".
  assert.deepEqual(body({ name: '   ', profileId: '', region: ' ' }), {});
});

test('each option alone sets exactly its field', () => {
  assert.deepEqual(body({ name: '  checkout-bot ' }), { name: 'checkout-bot' });
  assert.deepEqual(body({ profileId: 'bpf_01JABC' }), { profile_id: 'bpf_01JABC' });
  assert.deepEqual(body({ display: 'headful' }), { headful: true });
  assert.deepEqual(body({ display: 'headless' }), {});
  assert.deepEqual(body({ network: 'managed' }), { proxy: { type: 'managed' } });
  assert.deepEqual(body({ network: 'managed', managedCountry: 'us' }), { proxy: { type: 'managed', country: 'US' } });
  // An exit country the identity has no table for is still an exit country (proxy.ts takes every ISO code).
  assert.deepEqual(body({ network: 'managed', managedCountry: 'MC' }), { proxy: { type: 'managed', country: 'MC' } });
  assert.deepEqual(body({ network: 'custom', proxyServer: 'http://proxy.example.com:8080' }),
    { proxy: { type: 'custom', server: 'http://proxy.example.com:8080' } });
  assert.deepEqual(body({ identity: 'off' }), { fingerprint: false });
  assert.deepEqual(body({ identity: 'custom', fpCountry: 'de' }), { fingerprint: { country: 'DE' } });
  assert.deepEqual(body({ identity: 'custom', fpTimezone: 'Asia/Tokyo' }), { fingerprint: { timezone: 'Asia/Tokyo' } });
  assert.deepEqual(body({ identity: 'custom', fpLocale: 'ja-JP' }), { fingerprint: { locale: 'ja-JP' } });
  assert.deepEqual(body({ identity: 'custom', fpPlatform: 'mac' }), { fingerprint: { platform: 'mac' } });
  assert.deepEqual(body({ region: 'eu-west' }), { region: 'eu-west' });
  assert.deepEqual(body({ idle: '5' }), { idle_timeout_minutes: 5 });
  assert.deepEqual(body({ idle: '15' }), { idle_timeout_minutes: 15 });
  assert.deepEqual(body({ idle: '60' }), { idle_timeout_minutes: 60 });
  assert.deepEqual(body({ idle: 'custom', idleCustom: '120' }), { idle_timeout_minutes: 120 });
  assert.deepEqual(body({ idle: 'custom', idleCustom: String(IDLE_MAX) }), { idle_timeout_minutes: IDLE_MAX });
  assert.deepEqual(body({ webBotAuth: true }), { web_bot_auth: true });
});

test('a choice equal to the API default is left out', () => {
  // linux is the default platform, 0 minutes the default idle timeout, {} the automatic fingerprint.
  assert.deepEqual(body({ identity: 'custom', fpPlatform: 'linux' }), {});
  assert.deepEqual(body({ identity: 'custom' }), {});
  assert.deepEqual(body({ idle: 'custom', idleCustom: '0' }), {});
  assert.deepEqual(body({ idle: 'never', idleCustom: 'garbage' }), {});
  assert.deepEqual(body({ webBotAuth: false }), {});
});

test('fields of a mode the user did not pick are ignored', () => {
  const leftovers = { proxyServer: 'nonsense', proxyPassword: 'x', managedCountry: 'USA', fpCountry: 'XX', fpTimezone: 'Mars/Base' };
  assert.deepEqual(body({ ...leftovers, network: 'direct', identity: 'auto' }), {});
  assert.deepEqual(body({ ...leftovers, network: 'direct', identity: 'off' }), { fingerprint: false });
});

test('managed proxy with the automatic fingerprint: the fingerprint is left to follow the proxy', () => {
  assert.deepEqual(body({ network: 'managed', managedCountry: 'US', identity: 'auto' }), { proxy: { type: 'managed', country: 'US' } });
});

test('your own proxy with credentials and a country', () => {
  assert.deepEqual(body({
    network: 'custom', proxyServer: ' socks5://proxy.example.com:1080 ', proxyUsername: ' me ', proxyPassword: ' pass word ', proxyCountry: 'de',
  }), { proxy: { type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'me', password: ' pass word ', country: 'DE' } });
  // A username alone is allowed; the password is never trimmed.
  assert.deepEqual(body({ network: 'custom', proxyServer: 'https://[2001:db8::1]:443', proxyUsername: 'u' }),
    { proxy: { type: 'custom', server: 'https://[2001:db8::1]:443', username: 'u' } });
  assert.deepEqual(body({ network: 'custom', proxyServer: 'http://10.0.0.1:3128/' }),
    { proxy: { type: 'custom', server: 'http://10.0.0.1:3128/' } });
});

test('fingerprint off with a proxy and the rest: every option at once', () => {
  assert.deepEqual(body({ network: 'custom', proxyServer: 'http://p.example:8080', identity: 'off', display: 'headful' }),
    { proxy: { type: 'custom', server: 'http://p.example:8080' }, fingerprint: false, headful: true });
  const all = body(FULL);
  assert.deepEqual(all, {
    name: 'checkout-bot', profile_id: 'bpf_01', headful: true,
    proxy: { type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'me', password: 's3cret', country: 'DE' },
    fingerprint: { country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE', platform: 'windows' },
    region: 'eu-west', idle_timeout_minutes: 15, web_bot_auth: true,
  });
  assert.equal(fieldCount(all), 8);
});

test('the checks refuse what the API would, and name the field', () => {
  refused({ name: 'x'.repeat(65) }, 'name', /at most 64/);
  refused({ network: 'managed', managedCountry: 'USA' }, 'managedCountry', /2-letter/);
  refused({ network: 'managed', managedCountry: 'U1' }, 'managedCountry', /2-letter/);
  refused({ network: 'managed', managedCountry: 'uk' }, 'managedCountry', new RegExp(`UK is not one of the ${PROXY_COUNTRIES.length} countries`));
  refused({ network: 'managed', managedCountry: 'ZZ' }, 'managedCountry', /ZZ is not one of the 249 countries/);
  refused({ network: 'custom' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'ftp://proxy.example.com:21' }, 'proxyServer', /http, https or socks5/);
  refused({ network: 'custom', proxyServer: 'socks4://proxy.example.com:1080' }, 'proxyServer', /http, https or socks5/);
  refused({ network: 'custom', proxyServer: 'proxy.example.com:8080' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com:8080/path' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com:70000' }, 'proxyServer', /1 to 65535/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com:0' }, 'proxyServer', /1 to 65535/);
  refused({ network: 'custom', proxyServer: 'http://me:pw@proxy.example.com:8080' }, 'proxyServer', /their own fields/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyPassword: 'pw' }, 'proxyUsername', /needs a username/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyUsername: 'é'.repeat(128) }, 'proxyUsername', /255 bytes/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyUsername: 'u', proxyPassword: 'a\nb' }, 'proxyPassword', /control/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyCountry: 'Germany' }, 'proxyCountry', /2-letter/);
  refused({ identity: 'custom', fpCountry: 'XX' }, 'fpCountry', new RegExp(`XX is not one of the ${SUPPORTED_COUNTRIES.length} countries`));
  refused({ identity: 'custom', fpTimezone: 'Mars/Olympus_Mons' }, 'fpTimezone', /IANA/);
  refused({ identity: 'custom', fpTimezone: 'Europe/Berlin; rm -rf' }, 'fpTimezone', /IANA/);
  refused({ identity: 'custom', fpLocale: 'DE' }, 'fpLocale', /BCP 47/);
  refused({ identity: 'custom', fpLocale: 'english' }, 'fpLocale', /BCP 47/);
  refused({ identity: 'custom', fpPlatform: 'beos' as never }, 'fpPlatform', /linux, windows, mac/);
  refused({ region: 'r'.repeat(65) }, 'region', /region/);
  for (const bad of ['', ' ', '-1', '1.5', 'abc', String(IDLE_MAX + 1)]) {
    refused({ idle: 'custom', idleCustom: bad }, 'idleCustom', /whole minutes from 0 to 43200/);
  }
});

test('Copy as cURL: the same body, with the password read from the environment', () => {
  assert.match(curlFor({}), /-d '\{\}'$/);
  const b = body({ ...FULL, name: "bob's browser" });
  const cmd = curlFor(b);
  assert.ok(!cmd.includes('s3cret'), 'the password is not in the copied command');
  assert.ok(cmd.includes(`$${PASSWORD_ENV}`));
  assert.match(cmd, /^curl -X POST "\$PT_API_URL\/v1\/browsers" -H "Authorization: Bearer \$PT_TOKEN"/);
  // The -d argument, run through a real shell with the password in the environment, is the body.
  const arg = cmd.slice(cmd.indexOf("-d '") + 3);
  const sh = spawnSync('sh', ['-c', `printf '%s' ${arg}`], { env: { ...process.env, [PASSWORD_ENV]: 's3cret' }, encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr);
  assert.deepEqual(JSON.parse(sh.stdout), b);
});

// Create fields the API has (or is about to have, in open PRs) that the panel deliberately does not
// offer yet. A field the API adds that is neither in the panel nor here fails the test below.
const NOT_IN_PANEL_YET = new Set(['metadata', 'cdp_access', 'console_events', 'max_duration_minutes', 'on_expire']);

// The copies of the API's lists and limits must agree with apps/api. The panel never offers what the
// API refuses (a field, platform or country it does not have), and every create field the API has is
// either in the panel or named in NOT_IN_PANEL_YET. The panel offers exactly the API's countries.
test('the panel follows the API contract on main', () => {
  const fp = read('../../api/src/browsers/fingerprint.ts');
  const platforms = /export const PLATFORMS: readonly Platform\[\] = \[([^\]]*)\]/.exec(fp)![1];
  assert.deepEqual([...PLATFORMS], [...platforms.matchAll(/'(\w+)'/g)].map((m) => m[1]));
  const table = fp.slice(fp.indexOf('const COUNTRIES: Record<string, Locale> = {'), fp.indexOf('export const SUPPORTED_COUNTRIES'));
  const apiCountries = new Set([...table.matchAll(/^\s{2}([A-Z]{2}): \{/gm)].map((m) => m[1]));
  assert.deepEqual([...SUPPORTED_COUNTRIES].filter((c) => !apiCountries.has(c)), [], 'every panel country is one the API supports');
  assert.deepEqual([...apiCountries].filter((c) => !(SUPPORTED_COUNTRIES as readonly string[]).includes(c)), [], 'every API country is offered by the panel');

  const api = read('../../api/src/api/browsers.ts');
  // CreateBody is `z.object({...}).strict()`, or built from one as `CreateFields.extend({...})`:
  // its keys are then the base object's plus the ones the extend adds.
  const objectSrc = (name: string) => {
    const i = api.indexOf(`const ${name} = z.object({`);
    return i < 0 ? '' : api.slice(i, api.indexOf('}).strict();', i));
  };
  const ext = /const CreateBody = (\w+)\.extend\(\{/.exec(api);
  const create = objectSrc(ext ? ext[1] : 'CreateBody');
  assert.ok(create, 'CreateBody, or the object it extends, is found in api/browsers.ts');
  let extKeys: string[] = [];
  if (ext) {
    const open = ext.index + ext[0].length - 1;
    let depth = 0, end = open;
    for (let i = open; i < api.length; i++) {
      if (api[i] === '{') depth++;
      else if (api[i] === '}' && --depth === 0) { end = i; break; }
    }
    let inner = api.slice(open + 1, end), prev = '';
    while (inner !== prev) { prev = inner; inner = inner.replace(/\([^()]*\)|\{[^{}]*\}|\[[^[\]]*\]/g, ''); }
    extKeys = [...inner.matchAll(/(\w+)\s*:/g)].map((m) => m[1]);
  }
  const createKeys = [...new Set([...create.matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]).concat(extKeys))].sort();
  const panelKeys = Object.keys(body(FULL)).sort();
  assert.deepEqual(panelKeys.filter((k) => !createKeys.includes(k)), [], 'every panel field is a CreateBody field');
  assert.deepEqual(createKeys.filter((k) => !panelKeys.includes(k) && !NOT_IN_PANEL_YET.has(k)), [],
    'every CreateBody field is settable from the panel or named in NOT_IN_PANEL_YET');
  assert.match(create, new RegExp(`idle_timeout_minutes: z\\.number\\(\\)\\.int\\(\\)\\.min\\(0\\)\\.max\\(${IDLE_MAX}\\)`));
  const fpBody = api.slice(api.indexOf('const FingerprintBody'), api.indexOf('}).strict()]);'));
  const fpKeys = [...fpBody.matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(body(FULL).fingerprint as object).sort(), fpKeys);

  const proxy = read('../../api/src/browsers/proxy.ts');
  // A proxy country is checked against isoCountry.ts and nothing else, so the exit country list is that list.
  assert.match(proxy, /const Country = z\.string\(\)\.superRefine\(\(s, ctx\) => \{\n\s+const why = [^\n]*isoCountryProblem\(s\)/);
  const iso = read('../../api/src/isoCountry.ts');
  const assigned = iso.slice(iso.indexOf('const ASSIGNED = ('), iso.indexOf(").split(' ')"));
  assert.deepEqual([...PROXY_COUNTRIES], [...assigned.matchAll(/\b[A-Z]{2}\b/g)].map((m) => m[0]), 'the panel offers exactly the countries a proxy may name, in the API order');
  const keysOf = (name: string) => {
    const from = proxy.indexOf(`const ${name} = z.object({`);
    return [...proxy.slice(from, proxy.indexOf('}).strict();', from)).matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]).sort();
  };
  assert.deepEqual(Object.keys(body(FULL).proxy as object).sort(), keysOf('Custom'));
  // Every key of a managed proxy, targeting included, is settable from the panel.
  const managedFull = { network: 'managed', managedCountry: 'US', managedState: 'US-CA', managedCity: 'Los Angeles', managedAsn: 'AS7922', managedNetwork: 'mobile', managedStrict: true } as const;
  assert.deepEqual(Object.keys(body(managedFull).proxy as object).sort(), keysOf('Managed'));
  // The states the panel offers are the API's full tables (residentialTargeting.ts US, CA, AU), in its order.
  const targeting = read('../../api/src/residentialTargeting.ts');
  for (const cc of ['US', 'CA', 'AU']) {
    const from = targeting.indexOf(`const ${cc}: Record<string, [string, string]> = {`);
    const table = targeting.slice(from, targeting.indexOf('};', from));
    const api = [...table.matchAll(/(\w+): \['([^']+)', '[^']+'\]/g)].map((m) => [`${cc}-${m[1]}`, m[2]]);
    assert.ok(api.length > 5, `the API's ${cc} table was read`);
    assert.deepEqual(PROXY_STATES[cc]!.map(([c, n]) => [c, n]), api, `the panel's ${cc} states are the API's`);
  }
});

test('a managed proxy\'s state, city, ASN and pool: sent as the API takes them, refused as it would refuse them', () => {
  assert.deepEqual(body({ network: 'managed', managedCountry: 'us', managedState: 'us-ca' }), { proxy: { type: 'managed', country: 'US', state: 'US-CA' } });
  assert.deepEqual(body({ network: 'managed', managedCountry: 'DE', managedCity: '  Frankfurt   am Main ' }), { proxy: { type: 'managed', country: 'DE', city: 'Frankfurt am Main' } });
  assert.deepEqual(body({ network: 'managed', managedAsn: 'as7922' }), { proxy: { type: 'managed', asn: 7922 } });
  assert.deepEqual(body({ network: 'managed', managedNetwork: 'mobile' }), { proxy: { type: 'managed', network: 'mobile' } });
  // Left at their defaults, they add nothing: the body is what it was.
  assert.deepEqual(body({ network: 'managed', managedCountry: 'US', managedNetwork: 'residential' }), { proxy: { type: 'managed', country: 'US' } });
  // Only for the managed proxy.
  assert.deepEqual(body({ network: 'direct', managedState: 'US-CA', managedCity: 'Austin', managedAsn: '7922', managedNetwork: 'mobile' }), {});
  refused({ network: 'managed', managedState: 'US-CA' }, 'managedState', /pick the exit country first/);
  refused({ network: 'managed', managedCountry: 'DE', managedState: 'US-CA' }, 'managedState', /not a state of DE/);
  refused({ network: 'managed', managedCity: 'Paris' }, 'managedCity', /pick the exit country first/);
  refused({ network: 'managed', managedCountry: 'FR', managedCity: 'Paris; rm' }, 'managedCity', /letters, spaces/);
  refused({ network: 'managed', managedAsn: 'AS0' }, 'managedAsn', /autonomous system number/);
  refused({ network: 'managed', managedAsn: '4294967296' }, 'managedAsn', /autonomous system number/);
  refused({ network: 'managed', managedNetwork: 'satellite' as any }, 'managedNetwork', /residential or mobile/);
  // The copied command carries them as the panel sends them.
  assert.match(curlFor(body({ network: 'managed', managedCountry: 'US', managedCity: 'Austin', managedNetwork: 'mobile' })),
    /"proxy":\{"type":"managed","country":"US","city":"Austin","network":"mobile"\}/);
});

test('the panel picks a state from the country\'s list, and another country clears it', () => {
  const src = read('../app/dashboard/BrowsersTab.tsx');
  assert.match(src, /PROXY_STATES\[form\.managedCountry\] && field\('State \(optional\)'/);
  assert.match(src, /'managedCountry' in patch && patch\.managedCountry !== f\.managedCountry \? \{ managedState: '' \} : \{\}/);
  assert.match(src, /seg\('managedNetwork', 'Exit pool', \[\['residential', 'Residential'\], \['mobile', 'Mobile'\]\]\)/);
});

// The tab opens the side panel, and the panel posts what browser-create.ts builds.
test('BrowsersTab opens the New browser panel, not the old name-only modal', () => {
  const src = read('../app/dashboard/BrowsersTab.tsx');
  assert.ok(!src.includes('NewBrowserModal'), 'the name-only modal is gone');
  const start = src.indexOf('function NewBrowserPanel(');
  assert.ok(start > 0, 'NewBrowserPanel exists');
  const panel = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(panel, /return h\(Drawer, \{/);
  assert.match(panel, /const out = buildCreateBody\(form, \{ targeting \}\);/);
  assert.match(panel, /api\.post\('\/v1\/browsers', out\.body, /);
  // The button counts the start up live; it never promises a worst case ("up to 90 s").
  assert.match(panel, /working: `Starting… \$\{startSeconds\(elapsed\)\}`/);
  assert.ok(!/up to 90/.test(panel));
  assert.match(panel, /h\(InlineError, \{ msg: err/);
  assert.match(src, /showNew && h\(NewBrowserPanel, \{/);
  // Every form field has a control in the panel.
  for (const key of Object.keys(DEFAULT_FORM)) {
    assert.ok(new RegExp(`(form\\.${key}\\b|'${key}')`).test(panel), `the panel has a control for ${key}`);
  }
});

test('the exit country is a dropdown of every country a proxy may name, Any country first', () => {
  const src = read('../app/dashboard/BrowsersTab.tsx');
  assert.match(src, /select\('managedCountry', \[\['', 'Any country'\], \.\.\.countriesByName\(PROXY_COUNTRIES\)\.map\(\(c\) => \[c, countryLabel\(c\)\]\)\]\)/);
  const listed = countriesByName(PROXY_COUNTRIES);
  assert.equal(listed.length, 249);
  assert.deepEqual([...listed].sort(), [...PROXY_COUNTRIES].sort());
  const names = listed.map((c) => countryLabel(c).replace(/^[A-Z]{2} · /, ''));
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')));
  // A caller that changes the list it got back changes nothing for the next render.
  const first = listed[0];
  listed.reverse();
  assert.equal(countriesByName(PROXY_COUNTRIES)[0], first);
});

test('the residential note shows the live per-GiB prices, and the same words without a number when they are missing', () => {
  assert.equal(residentialNote({ residential_gib_usd: 8, egress_gib_usd: 0.04 }),
    'Residential IP from Platinum’s proxy: $8.00 per GiB (both directions), plus egress at $0.04 per GiB sent. Needs an organization that has bought credits.');
  assert.match(residentialNote({ residential_gib_usd: 6.5, egress_gib_usd: 0.0035 }), /: \$6\.50 per GiB \(both directions\), plus egress at \$0\.0035 per GiB sent\./);
  const without = 'Platinum’s residential proxy. Billed per GiB, like the residential proxy for sandboxes. Needs an organization that has bought credits.';
  for (const missing of [null, undefined, {}, { residential_gib_usd: 8 }, { residential_gib_usd: Number.NaN, egress_gib_usd: 0.04 },
    { residential_gib_usd: -1, egress_gib_usd: 0.04 }, { residential_gib_usd: '8' as never, egress_gib_usd: 0.04 }]) {
    assert.equal(residentialNote(missing), without);
  }
  // The panel reads them from the API (GET /v1/browsers/limits, live pricing config), never from a copy.
  const src = read('../app/dashboard/BrowsersTab.tsx');
  assert.match(src, /api\.get\('\/v1\/browsers\/limits', \{ quiet: true \}\)\s*\.then\(\(r\) => \{ if \(!cancelled\) setPrices\(r\?\.prices \?\? null\); \}\)/);
  assert.match(src, /h\(Note, null, residentialNote\(prices\)\)/);
  assert.ok(!/\$\d+(\.\d+)? per GiB/.test(src), 'no price is typed into the panel');
  const limits = read('../../api/src/browsers/limits.ts');
  assert.match(limits, /prices: browserPrices\(\),/);
  assert.match(limits, /residential_gib_usd: meterPrice\(K\.RESIDENTIAL_PRICE\) \/ 1_000_000/);
  assert.match(limits, /egress_gib_usd: meterPrice\(K\.EGRESS_PRICE\) \/ 1_000_000/);
});

test('the identity country list holds every supported country once, by English name', () => {
  const listed = countriesByName();
  assert.equal(listed.length, SUPPORTED_COUNTRIES.length);
  assert.deepEqual([...listed].sort(), [...SUPPORTED_COUNTRIES].sort());
  const names = listed.map((c) => countryLabel(c).replace(/^[A-Z]{2} · /, ''));
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')));
  assert.equal(countryLabel('DE'), 'DE · Germany');
});

test('a start reads in tenths of a second', () => {
  assert.equal(startSeconds(0), '0.0 s');
  assert.equal(startSeconds(1260), '1.3 s');
  assert.equal(startSeconds(-5), '0.0 s');
});

test('re-review 3: targeting controls only for an org that may target, by the API\'s own /me rule', () => {
  // The API's /me says so with the same predicate create enforces (residentialGrants.ts).
  const auth = read('../../api/src/api/auth.ts');
  assert.match(auth, /residentialTargetingEnabled: residentialProxyConfigured\(\) && cfgBool\(K\.RESIDENTIAL_PROXY\) && residentialTargetingEnabled\(auth\.orgId\),/);
  const grants = read('../../api/src/residentialGrants.ts');
  assert.match(grants, /export function residentialTargetingOff\(res: unknown, orgId: string \| null\)[^\n]*\n[^\n]*residentialTargetingEnabled\(orgId\)/);
  // The tab hands the feature to the panel, and every targeting control is behind it.
  const src = read('../app/dashboard/BrowsersTab.tsx');
  assert.match(src, /h\(NewBrowserPanel, \{ api, ui, targeting: !!me\?\.features\?\.residentialTargetingEnabled,/);
  const panel = src.slice(src.indexOf('function NewBrowserPanel('), src.indexOf('export function BrowsersTab('));
  // The managed section's children: a line at its children's indent starts one, deeper lines continue it.
  const managed = panel.slice(panel.indexOf("form.network === 'managed' && h('div'"), panel.indexOf("form.network === 'custom' && h('div'"));
  const children: string[] = [];
  for (const line of managed.split('\n').slice(1)) {
    if (/^ {10}\S/.test(line)) children.push(line.trim());
    else if (children.length) children[children.length - 1] += '\n' + line;
  }
  assert.ok(children.length >= 5, 'the managed section was read');
  for (const key of ['managedState', 'managedCity', 'managedAsn', 'managedNetwork', 'managedStrict']) {
    const holding = children.filter((c) => new RegExp(`(select|text|seg)\\('${key}'|form\\.${key}\\b`).test(c));
    assert.ok(holding.length >= 1, `the panel has a control for ${key}`);
    for (const c of holding) assert.ok(c.startsWith('targeting && '), `${key} renders only with targeting: ${c.slice(0, 60)}`);
  }
  // The country and the price note show either way.
  assert.ok(children.some((c) => c.startsWith("field('Exit country'")));
  assert.equal((panel.match(/buildCreateBody\(form, \{ targeting \}\)/g) ?? []).length, 2, 'create and Copy as cURL build with the same rule');
  // Off, nothing beyond the country is sent, whatever the form holds.
  const typed = { network: 'managed', managedCountry: 'US', managedState: 'US-CA', managedCity: 'Austin', managedAsn: '7922', managedNetwork: 'mobile', managedStrict: true } as const;
  assert.deepEqual(body(typed, false), { proxy: { type: 'managed', country: 'US' } });
  assert.deepEqual(buildCreateBody(typed).body, { proxy: { type: 'managed', country: 'US' } }, 'off unless the caller says the org may target');
});

test('re-review 2/8: strict_target is sent with a state or city only; a city of combining marks alone is refused', () => {
  assert.deepEqual(body({ network: 'managed', managedCountry: 'US', managedCity: 'Austin', managedStrict: true }),
    { proxy: { type: 'managed', country: 'US', city: 'Austin', strict_target: true } });
  refused({ network: 'managed', managedCountry: 'US', managedStrict: true }, 'managedStrict', /needs a state or a city/);
  refused({ network: 'managed', managedCountry: 'FR', managedCity: '\u0301\u0301' }, 'managedCity', /letters, spaces/);
});
