// Extensions end to end against a real Chromium (Chrome for Testing, the guest's build): an
// extension uploaded as a zip is normalized (extensions.ts), put on disk by the guest's own
// install step (extensionsGuest.ts INSTALL_JS, run by node as in the guest), and Chromium started
// with the guest's switches plus the launch flags that step wrote runs its content script on a
// page, under the chrome.runtime.id extensions.ts computed for its folder. A page sees nothing
// else of it: window.chrome.runtime and navigator.webdriver read as without it.
//
// Where `sudo -n unshare` works (a private mount namespace, so no policy reaches any other
// Chromium on the machine), the policy too: a policy blocking '*' (as the headful browser's, open
// #4018) stops the extension loading, and the extensions' policy file beside it, sorting after it,
// lets it load again.
//
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have Playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from './image';
import { chromeIdForPath, packFiles, parseExtension } from './extensions';
import { EXTENSION_POLICY_FILE, INSTALL_JS, extensionPolicy } from './extensionsGuest';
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
const BASE_PORT = 24000 + Math.floor(Math.random() * 2000);
let runs = 0;
const dirs: string[] = [];
const procs: { kill: (s?: number) => void }[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

const site = Bun.serve({ port: 0, fetch: () => new Response('<html><body>hello</body></html>', { headers: { 'content-type': 'text/html' } }) });
afterAll(() => site.stop(true));

/** The guest's switches with this test's port and profile, then the launch flags. */
const argv = (port: number, profile: string, launch: string[]) => [
  ...CHROMIUM_FLAGS.filter((f) => !f.startsWith('--remote-debugging-port=') && !f.startsWith('--user-data-dir=')),
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...launch, 'about:blank',
];

/** Start Chromium (`wrap`: a command it runs under, which writes Chromium's pid to `pidFile`), open
 *  the test page, read what the page sees, stop it. */
async function pageSees(launch: string[], wrap: string[] = [], pidFile?: string): Promise<{ ext: string | null; runtime: string; webdriver: unknown }> {
  const PORT = BASE_PORT + runs++;
  const p = Bun.spawn([...wrap, chrome!, ...argv(PORT, tmp('pt-ext-prof-'), launch)], { stdout: 'ignore', stderr: 'ignore' });
  procs.push(p);
  try {
    let tabs: any[] = [];
    for (let i = 0; i < 150 && !tabs.length; i++) {
      try { tabs = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json() as any[]).filter((t) => t.type === 'page'); }
      catch { /* not listening yet */ }
      if (!tabs.length) await Bun.sleep(100);
    }
    if (!tabs.length) throw new Error('Chromium did not start');
    const w = new WebSocket(tabs[0].webSocketDebuggerUrl);
    await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
    let id = 0; const pend = new Map<number, (x: any) => void>();
    w.onmessage = (m) => { const x = JSON.parse(String(m.data)); pend.get(x.id)?.(x); };
    const send = (method: string, params: object = {}) => new Promise<any>((r) => { const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params })); });
    await send('Page.enable');
    await send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` });
    let out: any = null;
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(100);
      const r = await send('Runtime.evaluate', {
        returnByValue: true,
        expression: `document.readyState === 'complete' ? ({ ext: document.documentElement.getAttribute('data-pt-ext'),
          runtime: typeof (window.chrome && window.chrome.runtime), webdriver: navigator.webdriver }) : null`,
      });
      out = r.result?.result?.value ?? null;
      if (out) break;
    }
    w.close();
    if (!out) throw new Error('the page never finished loading');
    return out;
  } finally {
    // Wrapped, `p` is sudo, which does not pass SIGKILL on: Chromium is killed by its own pid.
    const pid = pidFile && existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
    if (pid > 1) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    p.kill(9);
    await p.exited;
  }
}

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

const ID = 'bex_01KZE2E0000000000000000001';
const parsed = parseExtension(makeZip(probeExtension()));

test.skipIf(!chrome)('an attached extension\'s content script runs on a page, under the ID computed for its folder; nothing else shows', async () => {
  const root = tmp('pt-ext-root-');
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, packFiles(parsed.files), chromeIdForPath(`${root}/${ID}`));
  expect(launch).toEqual(['--disable-quic', `--load-extension=${root}/${ID}`]);
  const without = await pageSees(['--disable-quic']);
  const withExt = await pageSees(launch);
  expect(withExt.ext).toBe(chromeIdForPath(`${root}/${ID}`));
  expect(without.ext).toBeNull();
  // The page's own world: no chrome.runtime (no externally_connectable) and webdriver as without it.
  expect({ runtime: withExt.runtime, webdriver: withExt.webdriver }).toEqual({ runtime: without.runtime, webdriver: without.webdriver });
  expect(withExt.runtime).toBe('undefined');
}, 60_000);

/** The namespace step: private tmpfs over /etc/opt (the policies Chrome for Testing reads) and
 *  /var/lib (the extension at its guest path, so the ID is the guest's); the headful browser's
 *  policy (#4018, its extension keys) always; the install step puts the files and our policy
 *  file in, and `screen-only` takes our policy file out again; then the command as this user. */
const NS_SH = `stage=$1 pdir=$2 mode=$3 pol=$4 node=$5 guest=$6 id=$7 uid=$8 gid=$9; shift 9
mount -t tmpfs tmpfs /etc/opt && mount -t tmpfs tmpfs /var/lib || exit 1
mkdir -p "$pdir" && cp "$stage/pt-screen.json" "$pdir/" && cp "$stage/bundle.keep" "$stage/bundle" || exit 1
"$node" -e "$(cat "$stage/install.js")" /var/lib/pt-browser-ext "$pdir/pt-x-extensions.json" "$pol" "$stage/flags" '' "--load-extension=$guest" "$id=$stage/bundle" | grep -q '"ok":true' || exit 1
[ "$mode" = ours ] || rm -f "$pdir/pt-x-extensions.json"
chmod -R a+rX /etc/opt /var/lib
setpriv --reuid="$uid" --regid="$gid" --init-groups "$@" &
echo $! >"$stage/pid.$mode"; wait`;

test.skipIf(!canUnshare)('a policy blocking \'*\' stops it loading; the extensions\' policy, sorting after it, lets it load', async () => {
  const stage = tmp('pt-ext-ns-');
  const guestDir = `/var/lib/pt-browser-ext/${ID}`;
  const chromeId = chromeIdForPath(guestDir);
  const node = Bun.spawnSync(['node', '-e', 'console.log(process.execPath)']).stdout.toString().trim();
  writeFileSync(join(stage, 'bundle.keep'), packFiles(parsed.files));
  writeFileSync(join(stage, 'install.js'), INSTALL_JS);
  writeFileSync(join(stage, 'ns.sh'), NS_SH);
  writeFileSync(join(stage, 'pt-screen.json'), JSON.stringify({ ExtensionInstallBlocklist: ['*'], ExtensionSettings: { '*': { installation_mode: 'blocked' } } }));
  const wrap = (mode: 'ours' | 'screen-only') => ['sudo', '-n', 'unshare', '-m', 'sh', join(stage, 'ns.sh'), stage,
    EXTENSION_POLICY_FILE.replace(/\/[^/]+$/, ''), mode, JSON.stringify(extensionPolicy([chromeId])), node, guestDir, ID,
    String(process.getuid!()), String(process.getgid!()), 'env', `HOME=${homedir()}`];
  // The files are put in by the same step both times; only our policy file differs.
  const blocked = await pageSees([`--load-extension=${guestDir}`], wrap('screen-only'), join(stage, 'pid.screen-only'));
  expect(blocked.ext).toBeNull();
  const allowed = await pageSees([`--load-extension=${guestDir}`], wrap('ours'), join(stage, 'pid.ours'));
  expect(allowed.ext).toBe(chromeId);
}, 90_000);
