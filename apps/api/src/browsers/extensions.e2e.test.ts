// Extensions end to end against a real Chromium (Chrome for Testing, the guest's build), with the
// guest's switches:
//   - an extension uploaded as a zip is normalized (extensions.ts), put on disk by the guest's own
//     install step (extensionsGuest.ts INSTALL_JS, run by node as in the guest), and its content
//     script runs on a page under the chrome.runtime.id extensions.ts computed for its folder; a
//     page sees nothing else of it (window.chrome.runtime, navigator.webdriver as without it);
//   - the load check (VERIFY_JS) finds a loaded extension and names one Chromium rejected;
//   - the restricted CDP filter (guest/cdp-filter.cjs, its policy proof answered yes as in
//     restricted.e2e.test.ts) hides the extension's content-script world from a client and
//     refuses a context id the client was not told of, while a full connection sees the world.
//
// Where `sudo -n unshare` works (a private mount namespace, so no policy reaches any other
// Chromium on the machine), the policy too:
//   - a policy blocking '*' (as the headful browser's, open #4018) stops the extension loading,
//     and the extensions' policy file beside it, sorting after it, lets it load again;
//   - that file blocks an extension whose update URL is the Chrome Web Store's, unless allowed by ID;
//   - a restricted browser's file keeps a page from opening the extension's own pages (a client's
//     script added to every new document would run there with the extension's powers), while its
//     content script and service worker still run.
//
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have Playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from './image';
import { chromeIdForPath, packFiles, parseExtension } from './extensions';
import { EXTENSION_POLICY_FILE, INSTALL_JS, VERIFY_JS, extensionPolicy } from './extensionsGuest';
import { makeZip, probeExtension } from './extensions.fixture';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const canUnshare = !!chrome && Bun.spawnSync(['sudo', '-n', 'unshare', '-m', 'true']).exitCode === 0;
// Below Linux's ephemeral range (32768-60999), as guest.e2e.test.ts; one port per Chromium, so a
// Chromium that outlived its run can never answer for the next.
const BASE_PORT = 24000 + Math.floor(Math.random() * 1500) * 2;
let runs = 0;
const dirs: string[] = [];
const procs: { kill: (s?: number) => void }[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

/** The test site, reached by a public-looking name (a restricted client may not send a page to 127.0.0.1). */
const SITE_HOST = 'pt-ext-site.test';
// /go?to=<url>: a page that sends itself there (a page's own navigation, which no client asked for).
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const to = new URL(req.url).searchParams.get('to');
    return new Response(to ? `<script>location.href=${JSON.stringify(to)}</script>` : '<html><body>hello</body></html>', { headers: { 'content-type': 'text/html' } });
  },
});
afterAll(() => site.stop(true));
const SITE = `http://${SITE_HOST}:${site.port}/`;

/** The guest's switches with this test's port and profile, then the launch flags. */
const argv = (port: number, profile: string, launch: string[]) => [
  ...CHROMIUM_FLAGS.filter((f) => !f.startsWith('--remote-debugging-port=') && !f.startsWith('--user-data-dir=')),
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1`, ...launch, 'about:blank',
];

type Chromium = { port: number; stop: () => Promise<void> };
/** Chromium on its own port (`wrap`: a command it runs under, which writes Chromium's pid to `pidFile`). */
async function start(launch: string[], wrap: string[] = [], pidFile?: string): Promise<Chromium> {
  const port = BASE_PORT + 2 * runs++;
  const p = Bun.spawn([...wrap, chrome!, ...argv(port, tmp('pt-ext-prof-'), launch)], { stdout: 'ignore', stderr: 'ignore' });
  procs.push(p);
  const stop = async () => {
    // Wrapped, `p` is sudo, which does not pass SIGKILL on: Chromium is killed by its own pid.
    const pid = pidFile && existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
    if (pid > 1) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    p.kill(9);
    await p.exited;
  };
  for (let i = 0; i < 150; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false);
    if (up) return { port, stop };
    await Bun.sleep(100);
  }
  await stop();
  throw new Error('Chromium did not start');
}

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error(`no connection to ${url}`)); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { call, events, close: () => w.close() };
}
const browserWs = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as any).webSocketDebuggerUrl as string;

/** A new tab on `url` over a flat session: what its page world reads once loaded. `before` runs
 *  first on the session (a client's Page.addScriptToEvaluateOnNewDocument, say). */
async function onPage(wsUrl: string, url: string, expression: string, before?: (c: Awaited<ReturnType<typeof cdp>>, s: string) => Promise<void>) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const a = await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
    const s = a.result.sessionId as string;
    await c.call('Page.enable', {}, s);
    await before?.(c, s);
    await c.call('Page.navigate', { url }, s);
    let v: unknown = null;
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(100);
      const r = await c.call('Runtime.evaluate', { returnByValue: true, expression: `document.readyState === 'complete' ? (${expression}) : null` }, s);
      v = r.result?.result?.value ?? null;
      if (v !== null) break;
    }
    const info = await c.call('Target.getTargetInfo', { targetId: t.result.targetId });
    return { value: v, url: info.result?.targetInfo?.url as string };
  } finally { c.close(); }
}
const MARK = `({ ext: document.documentElement.getAttribute('data-pt-ext'), runtime: typeof (window.chrome && window.chrome.runtime), webdriver: navigator.webdriver })`;

/** The guest's install step, run by node as in the guest, into `root`; the launch flags it wrote. */
function install(root: string, policyFile: string, id: string, bundle: Buffer, chromeId: string): string[] {
  const d = tmp('pt-ext-step-');
  writeFileSync(join(d, 'bundle'), bundle);
  const flags = join(d, 'flags');
  const r = Bun.spawnSync(['node', '-e', INSTALL_JS, root, policyFile, JSON.stringify(extensionPolicy([chromeId])), flags,
    '--disable-quic', `--load-extension=${root}/${id}`, `${id}=${join(d, 'bundle')}`]);
  expect(JSON.parse(r.stdout.toString().trim()).ok).toBe(true);
  return readFileSync(flags, 'utf8').trim().split(/\s+/);
}
/** The guest's load check (VERIFY_JS) against a Chromium of this test. */
const verify = (port: number, ids: string[], waitS = 5) =>
  JSON.parse(Bun.spawnSync(['node', '-e', VERIFY_JS, String(port), String(waitS), ...ids]).stdout.toString().trim().split('\n').pop()!);

const ID = 'bex_01KZE2E0000000000000000001';
const parsed = await parseExtension(makeZip(probeExtension()));

test.skipIf(!chrome)('an attached extension\'s content script runs on a page, under the ID computed for its folder; nothing else shows', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(parsed.files), chromeId);
  expect(launch).toEqual(['--disable-quic', `--load-extension=${root}/${ID}`]);
  const plain = await start(['--disable-quic']);
  const without = (await onPage(await browserWs(plain.port), SITE, MARK)).value as any;
  await plain.stop();
  const b = await start(launch);
  try {
    const withExt = (await onPage(await browserWs(b.port), SITE, MARK)).value as any;
    expect(withExt.ext).toBe(chromeId);
    expect(without.ext).toBeNull();
    // The page's own world: no chrome.runtime (no externally_connectable) and webdriver as without it.
    expect({ runtime: withExt.runtime, webdriver: withExt.webdriver }).toEqual({ runtime: without.runtime, webdriver: without.webdriver });
    expect(withExt.runtime).toBe('undefined');
    // The load check: this one loaded; one Chromium never had is named.
    expect(verify(b.port, [chromeId])).toMatchObject({ ok: true, missing: [] });
    expect(verify(b.port, [chromeId, 'a'.repeat(32)], 1)).toMatchObject({ ok: false, missing: ['a'.repeat(32)] });
  } finally { await b.stop(); }
}, 60_000);

test.skipIf(!chrome)('L8: the load check names an extension Chromium rejected', async () => {
  // Written straight to disk, past extensions.ts: a content script file that is not there.
  const dir = join(tmp('pt-ext-bad-'), ID);
  mkdirSync(dir);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'broken', version: '1', content_scripts: [{ matches: ['http://*/*'], js: ['missing.js'] }] }));
  const b = await start([`--load-extension=${dir}`]);
  try {
    expect(verify(b.port, [chromeIdForPath(dir)], 3)).toMatchObject({ ok: false, missing: [chromeIdForPath(dir)] });
  } finally { await b.stop(); }
}, 30_000);

// ── the restricted CDP filter ───────────────────────────────────────────────

const FILTER = join(import.meta.dir, 'guest/cdp-filter.cjs');
/** The filter with its policy proof answered yes: the filter layer alone (restricted.e2e.test.ts). */
const filterOnly = (filter: string) => {
  const p = join(tmp('pt-ext-filter-'), 'filter-only.cjs');
  writeFileSync(p, `const f = require(${JSON.stringify(filter)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: async () => true }) };
`);
  return p;
};
/** The CDP proxy in front of `b` with the filter at `filter`. */
async function proxy(b: Chromium, filter: string): Promise<string> {
  const port = b.port + 1;
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(b.port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_CDP_ACCESS: 'restricted', PT_CDP_FILTER_FILE: filter } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) break;
    await Bun.sleep(100);
  }
  return `ws://127.0.0.1:${port}/`;
}

/** What a client on `wsUrl` learns of the extension's world on the test page: the contexts it is
 *  told of, and what evaluating chrome.runtime.id in each context id 1..40 gives. */
async function probeWorlds(wsUrl: string) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const s = (await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId as string;
    await c.call('Page.enable', {}, s);
    await c.call('Runtime.enable', {}, s);
    await c.call('Page.navigate', { url: SITE }, s);
    await Bun.sleep(1500);
    const told = c.events.filter((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === s).map((e) => e.params.context.origin as string);
    const reached: unknown[] = [];
    for (let id = 1; id <= 40; id++) {
      const r = await c.call('Runtime.evaluate', { contextId: id, returnByValue: true, expression: 'typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id || null' }, s);
      if (r.result?.result?.value) reached.push(r.result.result.value);
    }
    return { told, reached };
  } finally { c.close(); }
}

test.skipIf(!chrome)('H2: a restricted client is never told of an extension\'s content-script world and cannot name it; a full client can', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(parsed.files), chromeId);
  const b = await start(launch);
  try {
    // Full access, straight to Chromium: the world is there, and evaluating in it reads the extension.
    const full = await probeWorlds(await browserWs(b.port));
    expect(full.told.some((o) => o.startsWith('chrome-extension://'))).toBe(true);
    expect(full.reached).toContain(chromeId);
    // Through the filter: never told, and no guessed id reaches it.
    const restricted = await probeWorlds(await proxy(b, filterOnly(FILTER)));
    expect(restricted.told.length).toBeGreaterThan(0);
    expect(restricted.told.filter((o) => o.startsWith('chrome-extension://'))).toEqual([]);
    expect(restricted.reached).toEqual([]);
  } finally { await b.stop(); }
}, 60_000);

// ── the policy, in a private mount namespace ────────────────────────────────

/** The namespace step: private tmpfs over /etc/opt (the policies Chrome for Testing reads) and
 *  /var/lib (the extensions at their guest paths, so the IDs are the guest's); the headful
 *  browser's policy (#4018, its extension keys) always; each bundle unpacked by the install step,
 *  which writes our policy file, and `screen-only` takes our policy file out again; then the
 *  command as this user. */
const NS_SH = `stage=$1 pdir=$2 mode=$3 node=$4 uid=$5 gid=$6; shift 6
mount -t tmpfs tmpfs /etc/opt && mount -t tmpfs tmpfs /var/lib || exit 1
mkdir -p "$pdir" && cp "$stage/pt-screen.json" "$pdir/" || exit 1
for b in "$stage"/bex_*.keep; do id=$(basename "$b" .keep); cp "$b" "$stage/$id.ptx"
  "$node" -e "$(cat "$stage/install.js")" /var/lib/pt-browser-ext "$pdir/pt-x-extensions.json" "$(cat "$stage/policy.json")" "$stage/flags" '' --load-extension= "$id=$stage/$id.ptx" | grep -q '"ok":true' || exit 1
done
[ "$mode" = ours ] || rm -f "$pdir/pt-x-extensions.json"
chmod -R a+rX /etc/opt /var/lib
setpriv --reuid="$uid" --regid="$gid" --init-groups "$@" &
echo $! >"$stage/pid.$mode"; wait`;

/** Chromium in the namespace with `bundles` (bex id -> PTX1) at their guest paths and `policy` as ours. */
async function inNamespace(bundles: Record<string, Buffer>, policy: object, mode: 'ours' | 'screen-only') {
  const stage = tmp('pt-ext-ns-');
  const node = Bun.spawnSync(['node', '-e', 'console.log(process.execPath)']).stdout.toString().trim();
  for (const [id, b] of Object.entries(bundles)) writeFileSync(join(stage, `${id}.keep`), b);
  writeFileSync(join(stage, 'install.js'), INSTALL_JS);
  writeFileSync(join(stage, 'ns.sh'), NS_SH);
  writeFileSync(join(stage, 'policy.json'), JSON.stringify(policy));
  writeFileSync(join(stage, 'pt-screen.json'), JSON.stringify({ ExtensionInstallBlocklist: ['*'], ExtensionSettings: { '*': { installation_mode: 'blocked' } } }));
  const wrap = ['sudo', '-n', 'unshare', '-m', 'sh', join(stage, 'ns.sh'), stage, EXTENSION_POLICY_FILE.replace(/\/[^/]+$/, ''), mode, node,
    String(process.getuid!()), String(process.getgid!()), 'env', `HOME=${homedir()}`];
  const dirsOf = Object.keys(bundles).map((id) => `/var/lib/pt-browser-ext/${id}`);
  return start([`--load-extension=${dirsOf.join(',')}`], wrap, join(stage, `pid.${mode}`));
}
const loaded = async (b: Chromium) => {
  const c = await cdp(await browserWs(b.port));
  try { return ((await c.call('Extensions.getExtensions')).result?.extensions ?? []).filter((e: any) => e.enabled).map((e: any) => e.id).sort(); }
  finally { c.close(); }
};
const guestId = (id: string) => chromeIdForPath(`/var/lib/pt-browser-ext/${id}`);

test.skipIf(!canUnshare)('a policy blocking \'*\' stops it loading; the extensions\' policy, sorting after it, lets it load', async () => {
  const bundle = { [ID]: await packFiles(parsed.files) };
  const blocked = await inNamespace(bundle, extensionPolicy([guestId(ID)]), 'screen-only');
  try { expect((await onPage(await browserWs(blocked.port), SITE, MARK)).value).toMatchObject({ ext: null }); }
  finally { await blocked.stop(); }
  const allowed = await inNamespace(bundle, extensionPolicy([guestId(ID)]), 'ours');
  try { expect((await onPage(await browserWs(allowed.port), SITE, MARK)).value).toMatchObject({ ext: guestId(ID) }); }
  finally { await allowed.stop(); }
}, 90_000);

test.skipIf(!canUnshare)('L8: the policy blocks an extension whose update URL is the Chrome Web Store\'s unless its ID is allowed', async () => {
  // An extension that names the Web Store as its update URL, as a store CRX does, beside ours. The
  // upload takes the field off ours (extensions.ts); here it is written straight to the bundle.
  const OTHER = 'bex_01KZE2E0000000000000000002';
  const store = (over: Record<string, unknown>) => packFiles(new Map([...parsed.files, ['manifest.json', Buffer.from(JSON.stringify({
    ...JSON.parse(parsed.files.get('manifest.json')!.toString()), ...over,
  }))]]));
  const WS = 'https://clients2.google.com/service/update2/crx';
  const withStore = await inNamespace({ [ID]: await store({ update_url: WS }), [OTHER]: await store({ update_url: WS, name: 'other' }) },
    extensionPolicy([guestId(ID)]), 'ours');
  try { expect(await loaded(withStore)).toEqual([guestId(ID)]); }
  finally { await withStore.stop(); }
  // The control: the same extension without that update URL loads, so the URL is what blocked it.
  const control = await inNamespace({ [ID]: await packFiles(parsed.files), [OTHER]: await store({ name: 'other' }) }, extensionPolicy([guestId(ID)]), 'ours');
  try { expect(await loaded(control)).toEqual([guestId(ID), guestId(OTHER)].sort()); }
  finally { await control.stop(); }
}, 120_000);

test.skipIf(!canUnshare)('H2: a restricted browser\'s policy keeps a page off the extension\'s own pages; its content script and worker still run', async () => {
  // An extension with storage, a web-accessible page and a service worker.
  const ext = await parseExtension(makeZip([
    ...probeExtension({
      permissions: ['storage'], background: { service_worker: 'sw.js' },
      web_accessible_resources: [{ resources: ['war.html'], matches: ['http://*/*'] }],
    }),
    { name: 'sw.js', data: "chrome.storage.local.set({ secret: 'ext-secret-8c1' });" },
    { name: 'war.html', data: '<title>war</title>' },
  ]));
  const war = `chrome-extension://${guestId(ID)}/war.html`;
  // A client's script on every new document, then a page that sends itself to the extension's page.
  const leak = async (b: Chromium) => onPage(await browserWs(b.port), `${SITE}go?to=${encodeURIComponent(war)}`,
    "location.protocol === 'chrome-extension:' ? (window.__leak || 'no script') : null", async (c, s) => {
      await c.call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__leak = typeof (window.chrome && chrome.storage && chrome.storage.local);' }, s);
    });
  // Without chrome-extension://* (the policy of a browser that is not restricted): the page opens
  // it, and the client's script runs there with the extension's storage in reach.
  const open = await inNamespace({ [ID]: await packFiles(ext.files) }, extensionPolicy([guestId(ID)]), 'ours');
  try { expect(await leak(open)).toEqual({ url: war, value: 'object' }); }
  finally { await open.stop(); }
  const shut = await inNamespace({ [ID]: await packFiles(ext.files) }, extensionPolicy([guestId(ID)], { restricted: true }), 'ours');
  try {
    // Blocked by policy: the tab shows Chromium's error page, never the extension's document, so
    // the client's script never runs with the extension's powers.
    expect((await leak(shut)).value).toBeNull();
    // Still loaded, the content script still marks a page, and the worker still runs.
    expect(await loaded(shut)).toEqual([guestId(ID)]);
    expect((await onPage(await browserWs(shut.port), SITE, MARK)).value).toMatchObject({ ext: guestId(ID) });
    const targets = await (await fetch(`http://127.0.0.1:${shut.port}/json/list`)).json() as any[];
    expect(targets.some((t) => t.type === 'service_worker' && String(t.url).startsWith(`chrome-extension://${guestId(ID)}/`))).toBe(true);
  } finally { await shut.stop(); }
}, 120_000);
