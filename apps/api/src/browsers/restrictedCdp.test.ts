// Restricted CDP's pieces agree with each other: the path and env the template's CDP proxy reads
// are the ones the create writes, both supervisors start a restricted browser on about:blank, and
// the filter rides in the create rather than in the template's capped entrypoint.

import { expect, test } from 'bun:test';
import {
  BROWSER_SUPERVISOR, BROWSER_TEMPLATE_BUILD, CDP_ACCESS_ENV, CDP_FILTER_FILE, CDP_FILTER_JS, CHROMIUM_FLAGS, CHROMIUM_START_URL, FINGERPRINT_FLAGS,
  HEADFUL_FINGERPRINT_FLAGS, HEADFUL_FLAGS, HEADFUL_SUPERVISOR, HEADFUL_TEMPLATE_BUILD, LAUNCH_DIR, PROFILE_DIR, RESTRICTED_POLICY_FILE, guestFiles,
  restrictedCdpProbeCmd, restrictedPolicy, CLEAR_CERT_DECISIONS_JS, RESTRICTED_MARK, RESTRICTED_STATE, RESTRICTED_VERSION, restrictedMarkCmd,
  restrictedRestartCmd, restrictedStateCmd,
} from './image';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchFlags } from './proxy';
import { normalize as profileState } from './profiles';
import { TEMPLATE_ENTRYPOINT_MAX_GLOBAL } from '../api/templateSpecSteps';

test('the proxy in the template reads the filter where the create writes it, and the env the create sets', () => {
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const proxy = guestFiles(sup)['cdp-proxy.js'];
    expect(proxy).toContain(`"${CDP_FILTER_FILE}"`);
    expect(proxy).toContain(CDP_ACCESS_ENV);
    expect(proxy).toContain('"restricted"');
    // The filter itself is not in the template.
    expect(Object.keys(guestFiles(sup))).not.toContain('cdp-filter.cjs');
  }
  expect(CDP_FILTER_FILE.startsWith(`${LAUNCH_DIR}/`)).toBe(true);
  // Exported to the proxy and Chromium of a browser restored from the template's image (image.ts captureHold).
  expect(CDP_ACCESS_ENV.startsWith('PT_BROWSER_')).toBe(true);
});

test('a restricted browser\'s Chromium starts on about:blank, never its New Tab page (as every browser\'s does)', () => {
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const start = sup.split('\n').filter((l) => l.includes('/usr/bin/chromium') && !l.includes('warm-profile'));
    expect(start).toHaveLength(1);
    expect(start[0]).toContain(`$(cat $R/chromium.flags) ${CHROMIUM_START_URL} `);
    expect(CHROMIUM_START_URL).toBe('about:blank');
  }
});

test('the filter is too large for the template entrypoint, which still fits without it', () => {
  // A global template's cap: the browser templates are global (BROWSER_TEMPLATE_BUILD.global).
  for (const b of [BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD]) expect(Buffer.byteLength(b.entrypoint, 'utf8')).toBeLessThanOrEqual(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
  expect(BROWSER_TEMPLATE_BUILD.entrypoint.length + Buffer.from(CDP_FILTER_JS).toString('base64').length).toBeGreaterThan(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
});

test('the proof runs node on the script as one argument, never through a shell\'s parsing of it', () => {
  const cmd = restrictedCdpProbeCmd(20);
  expect(cmd.slice(0, 4)).toEqual(['sh', '-c', 'exec node -e "$1"', 'restricted-cdp-probe']);
  expect(cmd[4]).toContain("method:'Storage.getCookies'");
  expect(cmd[4]).toContain('const end=Date.now()+20000;');
});

test('a restricted browser\'s Chromium starts under a managed policy that blocks file://, its own pages and its DevTools port', () => {
  const port = Number(CHROMIUM_FLAGS.find((f) => f.startsWith('--remote-debugging-port='))!.split('=')[1]);
  expect(restrictedPolicy(port).URLBlocklist).toEqual(['file://*', 'chrome://*', 'chrome-untrusted://*', 'devtools://*', `*:${port}`]);
  // Only Chromium's own top-chrome UI is let back in: never file://, a settings page or the DevTools port.
  expect(restrictedPolicy(port).URLAllowlist).toEqual(['chrome://top-chrome']);
  // A certificate warning page cannot be clicked or typed past.
  expect(restrictedPolicy(port).SSLErrorOverrideAllowed).toBe(false);
  // Chrome for Testing reads this directory (the image links it to /etc/chromium/policies).
  expect(RESTRICTED_POLICY_FILE.startsWith('/etc/opt/chrome_for_testing/policies/managed/')).toBe(true);
  // Each supervisor sources its capture hold (and the headful one its display) from the guest
  // bundle (image.ts guestScripts): read the script it runs, those files put back where they are sourced.
  const run = (sup: string) => { const f = guestFiles(sup); return sup.replace('. $R/display.sh\n', f['display.sh'] ?? '').replace('. $R/hold.sh\n', f['hold.sh']); };
  for (const sup of [run(BROWSER_SUPERVISOR), run(HEADFUL_SUPERVISOR)]) {
    const lines = sup.split('\n');
    const write = lines.findIndex((l) => l.includes(RESTRICTED_POLICY_FILE));
    expect(write).toBeGreaterThan(-1);
    const line = lines[write];
    // Only for a restricted browser; a write that fails ends the supervisor before Chromium starts.
    expect(line.startsWith(`[ -z "$${CDP_ACCESS_ENV}" ] || {`)).toBe(true);
    expect(line.endsWith('|| exit 1')).toBe(true);
    expect(JSON.parse(/echo '([^']+)'/.exec(line)![1])).toEqual(restrictedPolicy(port));
    // Before the proxy and Chromium start, after a restored guest has exported the create's env.
    expect(write).toBeLessThan(lines.findIndex((l) => l.includes('/usr/bin/chromium') && !l.includes('warm-profile')));
    expect(write).toBeLessThan(lines.findIndex((l) => l.includes('cdp-proxy.js')));
    const restored = lines.findIndex((l) => l.includes('restored from the template image'));
    expect(restored).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(restored);
  }
});

test('no browser\'s Chromium starts with certificate checks or the same-origin policy off', () => {
  const launched = [
    ...CHROMIUM_FLAGS, ...HEADFUL_FLAGS, FINGERPRINT_FLAGS, HEADFUL_FINGERPRINT_FLAGS, BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR,
    ...Object.values(guestFiles(BROWSER_SUPERVISOR)), ...Object.values(guestFiles(HEADFUL_SUPERVISOR)),
    ...(['custom', 'managed', null] as const).flatMap((p) => launchFlags(null, p)),
  ];
  const loosened = /--(?:ignore-certificate-errors|ignore-ssl-errors|allow-insecure-localhost|ignore-urlfetcher-cert-requests|disable-web-security)/;
  expect(launched.filter((x) => loosened.test(x))).toEqual([]);
});

// ── an existing browser's guest kept current (service.ts keepRestrictedCurrent) ──────────────

const tmp = () => mkdtempSync(join(tmpdir(), 'pt-restricted-unit-'));
/** One of the guest commands, run here with its guest paths pointed at `paths` (argv index -> path). */
const runAt = (cmd: string[], paths: Record<number, string>) =>
  Bun.spawnSync(cmd.map((a, i) => paths[i] ?? a)).exitCode;

test('the version is this control plane\'s filter and policy, and the mark sits beside the filter, root\'s', () => {
  const policy = JSON.stringify(restrictedPolicy(Number(CHROMIUM_FLAGS.find((f) => f.startsWith('--remote-debugging-port='))!.split('=')[1])));
  expect(RESTRICTED_VERSION).toBe(createHash('sha256').update(CDP_FILTER_JS).update('\0').update(policy).digest('hex').slice(0, 16));
  expect(RESTRICTED_MARK.startsWith(`${LAUNCH_DIR}/`)).toBe(true);
});

test('the state check: current, the filter stale (no mark or another), or the policy stale too, whichever way the file was written', () => {
  const d = tmp();
  try {
    const mark = join(d, 'mark'), policy = join(d, 'policy');
    const cmd = restrictedStateCmd();
    expect(cmd.slice(0, 4)).toEqual(['sh', '-c', cmd[2], 'restricted-state']);
    expect([cmd[4], cmd[6]]).toEqual([RESTRICTED_MARK, RESTRICTED_POLICY_FILE]);
    const state = () => runAt(cmd, { 4: mark, 6: policy });
    const json = cmd[7];
    expect(state()).toBe(RESTRICTED_STATE.policyStale);
    // As the create writes it (printf) and as a supervisor does (echo, with a newline): both current.
    for (const body of [json, `${json}\n`]) {
      writeFileSync(policy, body);
      rmSync(mark, { force: true });
      expect(state()).toBe(RESTRICTED_STATE.filterStale);
      writeFileSync(mark, 'an older version');
      expect(state()).toBe(RESTRICTED_STATE.filterStale);
      expect(runAt(restrictedMarkCmd(), { 4: mark })).toBe(0);
      expect(readFileSync(mark, 'utf8')).toBe(RESTRICTED_VERSION);
      expect(state()).toBe(RESTRICTED_STATE.current);
    }
    // An older template's supervisor wrote its own policy at a cold boot: stale, whatever the mark says.
    writeFileSync(policy, JSON.stringify({ URLBlocklist: JSON.parse(json).URLBlocklist, URLAllowlist: JSON.parse(json).URLAllowlist }));
    expect(state()).toBe(RESTRICTED_STATE.policyStale);
    // The upgrade takes the mark away first.
    expect(runAt(restrictedMarkCmd(true), { 4: mark })).toBe(0);
    expect(existsSync(mark)).toBe(false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the clear takes every stored certificate decision out of Preferences and leaves the rest as it was', () => {
  const d = tmp();
  try {
    const f = join(d, 'Preferences');
    const clear = () => Bun.spawnSync(['node', '-e', CLEAR_CERT_DECISIONS_JS, f]).exitCode;
    // No file: nothing to do.
    expect(clear()).toBe(0);
    const prefs = { profile: { content_settings: { exceptions: {
      ssl_cert_decisions: { 'https://bank.test:443,*': { setting: { cert_exceptions_map: { '-202+x=': 1 }, version: 1 } } },
      cookies: { 'https://a.example:443,*': { setting: 1 } } } }, name: 'Person 1' }, browser: { window_placement: { maximized: true } } };
    writeFileSync(f, JSON.stringify(prefs));
    chmodSync(f, 0o600);
    expect(clear()).toBe(0);
    const { ssl_cert_decisions: _, ...kept } = prefs.profile.content_settings.exceptions;
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ ...prefs, profile: { ...prefs.profile, content_settings: { exceptions: kept } } });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    // None stored: the file is not written.
    const before = statSync(f).mtimeMs;
    Bun.sleepSync(20);
    expect(clear()).toBe(0);
    expect(statSync(f).mtimeMs).toBe(before);
    // A file that does not parse, or a link in its place, fails rather than be left as it is.
    writeFileSync(f, '{"profile":');
    expect(clear()).not.toBe(0);
    rmSync(f);
    symlinkSync(join(d, 'elsewhere'), f);
    expect(clear()).not.toBe(0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the upgrade\'s restart: the proxy always, Chromium and its decisions only with a new policy, as the browser user', () => {
  const filter = restrictedRestartCmd(false), policy = restrictedRestartCmd(true);
  expect([filter[3], filter[4], policy[4]]).toEqual(['restricted-restart', 'filter', 'policy']);
  expect(filter[2].split('\n')[0]).toBe("pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'");
  expect(filter[2]).toContain('[ "$1" = policy ] || exit 0');
  // The clear runs as the browser user, on this profile's Preferences, and fails the restart when it fails.
  expect(policy[2]).toContain('setpriv --reuid=kernel --regid=kernel --init-groups -- node -e "$2" "$3" || exit 5');
  expect([policy[5], policy[6]]).toEqual([CLEAR_CERT_DECISIONS_JS, `${PROFILE_DIR}/Default/Preferences`]);
});

test('a saved profile carries cookies and localStorage only: no Preferences, so no stored certificate decision, reaches a new browser', () => {
  const cookie = { name: 'sid', value: 'v', domain: 'bank.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' };
  const { json } = profileState({
    cookies: [{ ...cookie, ssl_cert_decisions: { 'https://bank.test:443,*': 1 } }],
    origins: [{ origin: 'https://bank.test', localStorage: [{ name: 'k', value: 'v' }], preferences: {} }],
    preferences: { profile: { content_settings: { exceptions: { ssl_cert_decisions: { 'https://bank.test:443,*': { setting: { cert_exceptions_map: { x: 1 } } } } } } } },
    ssl_cert_decisions: { 'https://bank.test:443,*': 1 },
  });
  expect(JSON.parse(json)).toEqual({ cookies: [cookie], origins: [{ origin: 'https://bank.test', localStorage: [{ name: 'k', value: 'v' }] }] });
  expect(json).not.toContain('ssl_cert_decisions');
});
