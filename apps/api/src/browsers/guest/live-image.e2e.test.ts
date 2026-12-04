// A live image's restore (image.ts LIVE_SH, guest/cdp-proxy.cjs liveApply), run for real against a
// local Chromium. The "guest" is a user, mount and PID namespace: /etc is a copy (so the restore
// renames /etc/localtime as in the guest, and the live policy is in Chromium's managed policy
// directory) and /proc shows only this test's processes (so the restore's kills reach only this
// Chromium). Chromium starts as the builder starts it: the class's launch identity, no TZ. The
// "restore" then runs the supervisor's own snippets (LIVE_ZONE, KILL_RESEEDED) and writes the
// release; the CDP proxy, started in live mode before it as in the builder, applies the identity.
// Skipped where no Chromium is found (PT_TEST_CHROME, or playwright's cache) or where this user may
// not make a user namespace.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS, KILL_RESEEDED, LIVE_POLICY, LIVE_POLICY_FILE, LIVE_ZONE } from '../image';
import { liveClassEnv } from '../liveImage';
import { type Fingerprint, fingerprintFor } from '../fingerprint';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const userns = process.platform === 'linux' && Bun.spawnSync(['unshare', '-rmpf', '--mount-proc', 'true']).exitCode === 0;
const ok = !!chrome && userns;
const chromeVersion = () => /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}
const until = async (f: () => boolean | Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await Bun.sleep(50); }
  return false;
};
const answers = async (port: number) => !!(await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null));

/** The builder: Chromium on the class's identity, no TZ, in its namespace, and the CDP proxy in live
 *  mode in front of it. `restore(zone)` runs the supervisor's zone switch and kills, as at a restore,
 *  and lists the namespace's Chromium processes before and after. */
async function builder(port: number) {
  const T = mkdtempSync(join(tmpdir(), 'pt-live-'));
  dirs.push(T);
  for (const d of ['etc', 'run', 'launch', 'profile']) mkdirSync(join(T, d));
  Bun.spawnSync(['cp', '-a', '/etc/.', join(T, 'etc')]);
  const pol = join(T, 'etc', LIVE_POLICY_FILE.replace(/^\/etc\//, ''));
  mkdirSync(pol.replace(/\/[^/]+$/, ''), { recursive: true });
  writeFileSync(pol, JSON.stringify(LIVE_POLICY));
  const flags = CHROMIUM_FLAGS.filter((f) => f !== '--metrics-recording-only')
    .map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}` : f.startsWith('--user-data-dir=') ? `--user-data-dir=${T}/profile` : f)
    .map((f) => `'${f}'`).join(' ');
  const list = `for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium*|chrome*|exe) t=$(tr '\\0' ' ' <$d/cmdline | grep -o -e '--type=[a-z-]*' -e 'utility-sub-type=[a-zA-Z.]*' | tr '\\n' ' '); echo "\${d#/proc/} \${t:-browser}";; esac; done`;
  const script = `mount --bind ${T}/etc /etc || exit 9
'${chrome}' ${flags} about:blank ${FINGERPRINT_FLAGS} >/dev/null 2>&1 &
echo $! >${T}/chrome.pid
until [ -f ${T}/swap ]; do sleep 0.02; done
PT_BROWSER_TZ=$(cat ${T}/swap)
(${list}) >${T}/before
${LIVE_ZONE}
${KILL_RESEEDED}
: >${T}/swapped
sleep 1.5; (${list}) >${T}/after; : >${T}/listed
while kill -0 $(cat ${T}/chrome.pid) 2>/dev/null; do sleep 0.1; done
: >${T}/chrome-exited
sleep 600`;
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: T, ...liveClassEnv('us-en-bare') };
  const ns = Bun.spawn(['unshare', '-rmpf', '--mount-proc', '--kill-child', 'sh', '-c', script], { env, stdout: 'ignore', stderr: 'inherit' });
  procs.push(ns);
  let log = '';
  const proxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { PATH: env.PATH, ...liveClassEnv('us-en-bare'), PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_RUN_DIR: join(T, 'run'), PT_BROWSER_FP_FILE: join(T, 'launch', 'fp'), PT_CONSOLE_EVENTS_FILE: join(T, 'launch', 'console-events'),
      PT_CDP_FILTER_FILE: join(T, 'launch', 'cdp-filter.cjs') },
    stdout: 'pipe', stderr: 'inherit',
  });
  procs.push(proxy);
  (async () => { for await (const b of proxy.stdout as any) log += Buffer.from(b).toString(); })();
  expect(await until(() => answers(port + 1), 20_000)).toBe(true);
  // The builder lets Chromium settle (LIVE_SETTLE_S): it watches /etc/localtime only from about 3 s
  // after its start (an after-startup task; local Chromium 159, 2026-12-04: a swap at 2 s was never
  // seen, at 4 s always).
  await Bun.sleep(5000);
  // The builder closes every tab before the capture (live-profile.cjs close).
  expect(Bun.spawnSync(['node', join(import.meta.dir, 'live-profile.cjs'), 'close', String(port + 1)]).exitCode).toBe(0);
  return {
    T, log: () => log,
    async restore(zone: string, fp: Fingerprint, mode: 'live' | 'restart') {
      writeFileSync(join(T, 'swap'), zone);
      expect(await until(() => existsSync(join(T, 'swapped')), 10_000)).toBe(true);
      writeFileSync(join(T, 'launch', 'fp'), Buffer.from(JSON.stringify(fp)).toString('base64') + '\n');
      writeFileSync(join(T, 'run', 'live-mode'), `${mode}\n`);
      writeFileSync(join(T, 'run', 'released'), '');
    },
    procs: async () => {
      expect(await until(() => existsSync(join(T, 'listed')), 10_000)).toBe(true);
      const parse = (f: string) => readFileSync(join(T, f), 'utf8').trim().split('\n').map((l) => { const [pid, ...t] = l.trim().split(/\s+/); return { pid, type: t.join(' ') }; });
      return { before: parse('before'), after: parse('after') };
    },
    chromeExited: () => existsSync(join(T, 'chrome-exited')),
  };
}

/** What a page reads of the identity, in the page target given. */
const AUDIT = `({ ua: navigator.userAgent, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, screen: [screen.width, screen.height],
  avail: [screen.availTop, screen.availHeight], outer: [outerWidth, outerHeight], pos: [screenX, screenY],
  dw: matchMedia('(device-width: ' + screen.width + 'px)').matches, langs: navigator.languages })`;
async function audit(c: Awaited<ReturnType<typeof cdp>>, targetId: string) {
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  return (await c.send('Runtime.evaluate', { expression: AUDIT, returnByValue: true }, sessionId)).result.value;
}

const PORT = 24000 + Math.floor(Math.random() * 1500) * 2;

test.skipIf(!ok)('a live restore: renderers and the network service start again, then the zone, screen, window and first tab are the browser\'s before a client gets through', async () => {
  const g = await builder(PORT);
  // Before the release a client from inside the guest (the builder's watch) gets through at once.
  const pre = await cdp(`ws://127.0.0.1:${PORT}/`);
  expect((await pre.send('Browser.getVersion')).product).toContain('Chrome/');
  pre.close();
  // A screen, window and zone other than the builder's (1920x1080, UTC).
  const fp = { ...fingerprintFor('live-e2e', { country: 'US', timezone: 'Asia/Tokyo' }, chromeVersion()),
    screen: { width: 1600, height: 900 }, workArea: { top: 32, bottom: 0 }, window: { width: 1600, height: 868 } };
  const t0 = Date.now();
  await g.restore('Asia/Tokyo', fp, 'live');
  const c = await cdp(`ws://127.0.0.1:${PORT}/`);
  const through = Date.now() - t0;
  // The first tab exists when the client is let through: exactly one page, made after the release.
  const pages = (await c.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page');
  expect(pages.length).toBe(1);
  const first = await audit(c, pages[0].targetId);
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const second = await audit(c, targetId);
  c.close();
  for (const r of [first, second]) {
    expect(r.tz).toBe('Asia/Tokyo');
    expect(r.ua).toBe(fp.userAgent);
    expect(r.screen).toEqual([1600, 900]);
    expect(r.avail).toEqual([32, 868]);
    expect(r.dw).toBe(true);
    expect(r.langs).toEqual(fp.languages);
  }
  expect(first.outer).toEqual([1600, 868]);
  expect(first.pos).toEqual([0, 32]);
  expect(g.log()).toMatch(/live image: identity applied in \d+ ms \(zone Asia\/Tokyo, screen 1600x900, window 1600x868\)/);
  // Every renderer and the network service of the image were killed, and Chromium started new ones.
  const { before, after } = await g.procs();
  const net = (l: { pid: string; type: string }[]) => l.filter((p) => p.type.includes('NetworkService')).map((p) => p.pid);
  const renderers = (l: { pid: string; type: string }[]) => l.filter((p) => p.type.includes('--type=renderer')).map((p) => p.pid);
  expect(net(before).length).toBe(1);
  expect(net(after).length).toBe(1);
  expect(net(after)[0]).not.toBe(net(before)[0]);
  expect(renderers(before).length).toBeGreaterThan(0);
  for (const pid of renderers(before)) expect(renderers(after)).not.toContain(pid);
  // The browser process itself goes on: its random state is the image's (image.ts LIVE_SH).
  const browser = (l: { pid: string; type: string }[]) => l.filter((p) => p.type === 'browser').map((p) => p.pid);
  expect(browser(after)).toEqual(browser(before));
  expect(g.chromeExited()).toBe(false);
  console.log(`live restore: client through ${through} ms after the release`);
}, 90_000);

test.skipIf(!ok)('a first tab that reads another zone closes Chromium, for a start with TZ, and no client gets the image\'s', async () => {
  const g = await builder(PORT + 2);
  const fp = fingerprintFor('live-e2e-zone', { country: 'US', timezone: 'Europe/Paris' }, chromeVersion());
  // The supervisor set Tokyo; the fingerprint says Paris (as if the swap had not reached Chromium).
  await g.restore('Asia/Tokyo', fp, 'live');
  expect(await until(() => g.chromeExited(), 15_000)).toBe(true);
  expect(g.log()).toContain('the first tab reads the zone "Asia/Tokyo", not "Europe/Paris"; restarting Chromium');
  expect(g.log()).not.toContain('identity applied');
}, 90_000);

test.skipIf(!ok)('released for a restart, the image\'s Chromium takes no client and gets no identity', async () => {
  const g = await builder(PORT + 4);
  const fp = fingerprintFor('live-e2e-restart', { country: 'US' }, chromeVersion());
  await g.restore('UTC', fp, 'restart');
  // A client waits for the Chromium that replaces it (the supervisor's loop starts one): none here.
  let through = false;
  const w = new WebSocket(`ws://127.0.0.1:${PORT + 4}/`);
  w.onopen = () => { through = true; };
  await Bun.sleep(2500);
  expect(through).toBe(false);
  w.close();
  expect(g.log()).toContain('live image: restart; waiting for the new Chromium');
  expect(g.log()).not.toContain('identity applied');
  // The image's Chromium never got a tab from the proxy.
  const list = await fetch(`http://127.0.0.1:${PORT + 5}/json/list`).then((r) => r.json()) as { type: string }[];
  expect(list.filter((t) => t.type === 'page').length).toBe(0);
}, 90_000);

/** Chromium on `dir` for a few seconds (in the namespace with the live policy when `policy`), then stopped. */
function runOnce(dir: string, port: number, flags: string[], policy: boolean) {
  const T = mkdtempSync(join(tmpdir(), 'pt-live-etc-'));
  dirs.push(T);
  Bun.spawnSync(['cp', '-a', '/etc/.', join(T, 'etc')]);
  if (policy) {
    const pol = join(T, 'etc', LIVE_POLICY_FILE.replace(/^\/etc\//, ''));
    mkdirSync(pol.replace(/\/[^/]+$/, ''), { recursive: true });
    writeFileSync(pol, JSON.stringify(LIVE_POLICY));
  }
  const f = flags.map((x) => x.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}` : x.startsWith('--user-data-dir=') ? `--user-data-dir=${dir}` : x)
    .map((x) => `'${x}'`).join(' ');
  return Bun.spawnSync(['unshare', '-rmpf', '--mount-proc', 'sh', '-c',
    `mount --bind ${T}/etc /etc && { '${chrome}' ${f} about:blank >/dev/null 2>&1 & c=$!; sleep 6; kill $c; wait $c; }; true`]);
}
const ids = (dir: string) => {
  const ls = JSON.parse(readFileSync(join(dir, 'Local State'), 'utf8')), pr = JSON.parse(readFileSync(join(dir, 'Default', 'Preferences'), 'utf8'));
  return { client: ls.user_experience_metrics?.client_id2, entropy: ls.user_experience_metrics?.limited_entropy_randomization_source,
    low: ls.user_experience_metrics?.low_entropy_source3, guid: pr.enterprise_profile_guid, device: pr.google?.services?.signin_scoped_device_id,
    signin: pr.signin?.allowed };
};
const tool = (...a: string[]) => Bun.spawnSync(['node', join(import.meta.dir, 'live-profile.cjs'), ...a]);

test.skipIf(!ok)('the image\'s profile: no UMA client id, sign-in off, its audit passes; a Chromium started after the scrub makes identifiers of its own', () => {
  const live = CHROMIUM_FLAGS.filter((f) => f !== '--metrics-recording-only');
  // As the live builder runs it: no client id, sign-in off by policy, the audit passes.
  const a = mkdtempSync(join(tmpdir(), 'pt-live-prof-'));
  dirs.push(a);
  runOnce(a, PORT + 10, live, true);
  const image = ids(a);
  expect(image.client).toBeUndefined();
  expect(image.signin).toBe(false);
  expect(typeof image.guid).toBe('string');
  expect(typeof image.device).toBe('string');
  expect(typeof image.entropy).toBe('string');
  expect(tool('audit', a).exitCode).toBe(0);
  // A restart after the restore: scrubbed, then Chromium makes its own.
  expect(tool('scrub', a).exitCode).toBe(0);
  const scrubbed = ids(a);
  expect([scrubbed.guid, scrubbed.device, scrubbed.entropy, scrubbed.low]).toEqual([undefined, undefined, undefined, undefined]);
  expect(existsSync(join(a, 'Default', 'GCM Store'))).toBe(false);
  runOnce(a, PORT + 12, live, true);
  const again = ids(a);
  for (const k of ['guid', 'device', 'entropy'] as const) {
    expect(typeof again[k]).toBe('string');
    expect(again[k]).not.toBe(image[k]);
  }
  // The regular flags (--metrics-recording-only) and no policy: the audit names both.
  const b = mkdtempSync(join(tmpdir(), 'pt-live-prof-'));
  dirs.push(b);
  runOnce(b, PORT + 14, CHROMIUM_FLAGS, false);
  expect(typeof ids(b).client).toBe('string');
  const r = tool('audit', b);
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain('a UMA client id (client_id2)');
  expect(r.stdout.toString()).toContain('browser sign-in on (signin.allowed)');
}, 90_000);
