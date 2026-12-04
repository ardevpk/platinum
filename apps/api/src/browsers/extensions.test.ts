// Chrome extensions, the pure half (extensions.ts, extensionsGuest.ts): reading a zip or a CRX
// with its limits, the manifest_version 3 checks, the permission classes (dangerous, and what a
// restricted or sealed browser refuses), Chrome's extension ID, the policy that lets the
// extensions load and nothing else be installed, and the in-guest install step, run for real on
// a temporary directory. The DB and route half is api/browserExtensions.int.test.ts; Chromium
// loading one is extensions.e2e.test.ts.
//
// Run: cd apps/api && bun test src/browsers/extensions.test.ts
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXTENSION_MAX_BYTES, EXTENSION_MAX_FILES, EXTENSION_ROOT, chromeIdForKey, chromeIdForPath, chromeIdOf, dangerousRefused,
  packFiles, parseExtension, readZip, restrictedBlockers, unpackFiles, unwrapCrx,
} from './extensions';
import { EXTENSION_POLICY_FILE, INSTALL_JS, extensionPolicy, installCmd, loadExtensionFlag } from './extensionsGuest';
import { BrowserError } from './service';
import { makeCrx2, makeCrx3, makeZip, probeExtension, rsaPublicKey } from './extensions.fixture';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const refusal = (f: () => unknown): [number, string, string] | null => {
  try { f(); } catch (e) { if (e instanceof BrowserError) return [e.status, e.code, e.message]; throw e; }
  return null;
};
const zipOf = (over: Record<string, unknown> = {}, matches?: string[]) => makeZip(probeExtension(over, matches));

describe('the archive', () => {
  test('a zip of a manifest_version 3 extension: its files, name, version and permissions', () => {
    const e = parseExtension(zipOf({ permissions: ['storage', 'scripting'], host_permissions: ['https://example.com/*'] }));
    expect([...e.files.keys()].sort()).toEqual(['cs.js', 'manifest.json']);
    expect([e.name, e.version, e.description, e.key]).toEqual(['pt-probe', '1.0.0', 'marks the page', null]);
    expect(e.permissions).toEqual(['scripting', 'storage']);
    expect(e.hostPermissions).toEqual(['http://*/*', 'https://example.com/*']);
  });

  test('one top folder holding the manifest is read from inside it; directories and a leading ./ are dropped', () => {
    const e = parseExtension(makeZip([
      { name: 'my-ext/', data: '' }, ...probeExtension().map((x) => ({ ...x, name: `my-ext/${x.name}` })), { name: './my-ext/icons/a.png', data: 'x' },
    ]));
    expect([...e.files.keys()].sort()).toEqual(['cs.js', 'icons/a.png', 'manifest.json']);
  });

  test('a name that leaves the folder, a symlink, an encrypted, lying, zip64 or unknown-method entry is refused', () => {
    const base = probeExtension();
    const cases: Array<[Buffer, string]> = [
      [makeZip([...base, { name: '../evil.js', data: 'x' }]), 'empty, . or .. path segment'],
      [makeZip([...base, { name: 'a/../../evil.js', data: 'x' }]), 'empty, . or .. path segment'],
      [makeZip([...base, { name: '/etc/passwd', data: 'x' }]), 'absolute path'],
      [makeZip([...base, { name: 'a\\b.js', data: 'x' }]), 'backslash'],
      [makeZip([...base, { name: 'link', data: '/etc/shadow', unixMode: 0o120777 }]), 'symbolic link'],
      [makeZip([...base, { name: 'x.js', data: 'x', flags: 1 }]), 'is encrypted'],
      [makeZip([...base, { name: 'x.js', data: 'abc', usize: 2 }]), 'does not inflate to its stated size'],
      [makeZip([...base, { name: 'x.js', data: 'abc', crc: 1 }]), 'fails its size or CRC check'],
      [makeZip([...base, { name: 'x.js', data: 'abc', method: 12 }]), 'compression method 12'],
      [makeZip([...base, { name: 'cs.js', data: 'again' }]), 'is in the zip twice'],
      [makeZip(base, { count: 0xffff }), 'zip64'],
      [Buffer.from('not a zip at all'), 'no zip directory found'],
    ];
    for (const [zip, says] of cases) {
      const r = refusal(() => parseExtension(zip));
      expect(r?.[0]).toBe(400);
      expect(r?.[1]).toBe('extension_invalid');
      expect(r?.[2]).toContain(says);
    }
  });

  test('a zip bomb is refused by its stated sizes before it is inflated; a lying entry by its real one', () => {
    const big = Buffer.alloc(41 * 1024 * 1024);
    expect(refusal(() => readZip(makeZip([{ name: 'big.bin', data: big }])))?.[2]).toContain('over 40 MiB unpacked');
    // States 10 bytes, inflates to 41 MiB: cut at 10 and refused.
    expect(refusal(() => readZip(makeZip([{ name: 'bomb.bin', data: big, usize: 10 }])))?.[2]).toContain('does not inflate to its stated size');
    const many = Array.from({ length: EXTENSION_MAX_FILES + 1 }, (_, i) => ({ name: `f${i}`, data: '' }));
    expect(refusal(() => readZip(makeZip(many)))?.[2]).toContain(`more than ${EXTENSION_MAX_FILES} files`);
    expect(refusal(() => parseExtension(Buffer.alloc(EXTENSION_MAX_BYTES + 1)))).toEqual([413, 'payload_too_large', 'extension: over 10 MiB']);
  });

  test('a CRX3 or CRX2: the zip inside, and its key into the manifest so the extension keeps its store ID', () => {
    const key = rsaPublicKey();
    for (const crx of [makeCrx3(zipOf(), key), makeCrx2(zipOf(), key)]) {
      const u = unwrapCrx(crx);
      expect(u.key?.equals(key)).toBe(true);
      const e = parseExtension(crx);
      expect(e.key).toBe(key.toString('base64'));
      expect(JSON.parse(e.files.get('manifest.json')!.toString()).key).toBe(key.toString('base64'));
      expect(chromeIdOf('bex_01KZ00000000000000000000AA', e.key)).toBe(chromeIdForKey(key));
    }
    // A manifest key wins over the CRX's and is kept as written.
    const own = rsaPublicKey().toString('base64');
    expect(parseExtension(makeCrx3(zipOf({ key: own }), key)).key).toBe(own);
    // A CRX of another version is not read as a zip.
    const v4 = makeCrx3(zipOf(), key); v4.writeUInt32LE(4, 4);
    expect(refusal(() => parseExtension(v4))?.[2]).toContain('CRX version 4');
  });

  test('the stored bundle round-trips the files byte for byte', () => {
    const files = new Map([['manifest.json', Buffer.from('{}')], ['a/b/ü.js', Buffer.from([0, 1, 2, 255])], ['empty', Buffer.alloc(0)]]);
    const back = unpackFiles(packFiles(files));
    expect([...back.keys()]).toEqual([...files.keys()]);
    for (const [k, v] of files) expect(back.get(k)!.equals(v)).toBe(true);
  });
});

describe('the manifest', () => {
  const says = (over: Record<string, unknown>) => refusal(() => parseExtension(zipOf(over)))?.[2] ?? null;
  test('manifest_version 3 only, a name, a version Chrome takes, and every file it names', () => {
    expect(says({ manifest_version: 2 })).toContain('manifest_version must be 3');
    expect(says({ name: '' })).toContain('manifest name');
    expect(says({ version: '1.2.3.4.5' })).toContain('manifest version');
    expect(says({ version: '70000' })).toContain('manifest version');
    expect(says({ background: { service_worker: 'sw.js' } })).toContain('background.service_worker names "sw.js"');
    expect(says({ background: { scripts: ['bg.js'] } })).toContain('manifest_version 2');
    expect(says({ content_scripts: [{ matches: ['<all_urls>'], js: ['missing.js'] }] })).toContain('content_scripts[0].js names "missing.js"');
    expect(says({ permissions: 'cookies' })).toContain('permissions must be a list of strings');
    expect(refusal(() => parseExtension(makeZip([{ name: 'manifest.json', data: '{nope' }])))?.[2]).toContain('manifest.json is not valid JSON');
    expect(refusal(() => parseExtension(makeZip([{ name: 'readme.txt', data: 'x' }])))?.[2]).toContain('no manifest.json');
  });

  test('a localized name and description come from the default locale', () => {
    const e = parseExtension(makeZip([
      ...probeExtension({ name: '__MSG_appName__', description: '__MSG_appDesc__', default_locale: 'en' }),
      { name: '_locales/en/messages.json', data: JSON.stringify({ appName: { message: 'Probe' }, appdesc: { message: 'It probes' } }) },
    ]));
    expect([e.name, e.description]).toEqual(['Probe', 'It probes']);
  });
});

describe('permissions', () => {
  test('dangerous ones are refused unless allowed by name', () => {
    expect(dangerousRefused(['debugger', 'storage', 'proxy', 'nativeMessaging', 'privacy'], ['proxy'])).toEqual(['debugger', 'nativeMessaging', 'privacy']);
    expect(dangerousRefused(['storage', 'tabs', 'scripting'], [])).toEqual([]);
  });

  test('what a restricted or sealed browser refuses: cookies, debugger, webRequest, downloads, and file:// reach', () => {
    const blockers = (permissions: string[], hostPermissions: string[] = []) => restrictedBlockers({ permissions, hostPermissions });
    expect(blockers(['storage', 'scripting', 'tabs', 'declarativeNetRequest'], ['*://*/*', 'https://example.com/*'])).toEqual([]);
    expect(blockers(['cookies'])).toEqual(['the cookies permission reads every cookie, httpOnly ones included']);
    expect(blockers(['webRequest'], ['https://example.com/*'])).toEqual(['the webRequest permission reads Cookie and Set-Cookie headers']);
    expect(blockers(['debugger'])).toHaveLength(1);
    expect(blockers(['downloads'])[0]).toContain('file:// URLs');
    expect(blockers([], ['<all_urls>'])[0]).toContain('"<all_urls>" reaches file:// URLs');
    expect(blockers([], ['file:///*'])[0]).toContain('"file:///*" reaches file:// URLs');
    // Optional permissions and content script matches count: the extension can hold them.
    const e = parseExtension(zipOf({ optional_permissions: ['cookies'] }, ['<all_urls>']));
    expect(restrictedBlockers(e)).toHaveLength(2);
  });
});

describe('Chrome\'s ID and the guest step', () => {
  test('an unpacked extension\'s ID is its folder\'s; each stored extension has its own folder', () => {
    // Measured: Chrome for Testing 159 loaded an extension from this folder (in a private mount of
    // /var/lib, 2026-12-04) and its content script read this chrome.runtime.id.
    const id = 'bex_01KZ00000000000000000000AA';
    expect(chromeIdForPath(`${EXTENSION_ROOT}/${id}`)).toBe('mgncaibmfjjfnggmekfdilmcojpnempg');
    expect(chromeIdOf(id, null)).toBe('mgncaibmfjjfnggmekfdilmcojpnempg');
    expect(chromeIdOf(id, null)).toMatch(/^[a-p]{32}$/);
  });

  test('the policy allows the extensions and every other install stays shut', () => {
    expect(extensionPolicy(['aaaabbbbccccddddeeeeffffgggghhhh'])).toEqual({
      ExtensionInstallBlocklist: [], ExtensionInstallAllowlist: ['aaaabbbbccccddddeeeeffffgggghhhh'], ExtensionInstallSources: [],
      ExtensionAllowedTypes: ['extension'],
      ExtensionSettings: {
        '*': { installation_mode: 'allowed', install_sources: [], allowed_types: ['extension'] },
        'update_url:https://clients2.google.com/service/update2/crx': { installation_mode: 'blocked' },
        aaaabbbbccccddddeeeeffffgggghhhh: { installation_mode: 'allowed' },
      },
    });
    // Named to sort after the restricted policy and the headful screen policy (#4018).
    const name = EXTENSION_POLICY_FILE.split('/').pop()!;
    expect([name, 'pt-restricted-cdp.json', 'pt-screen.json', 'policy.json'].sort().pop()).toBe(name);
    expect(loadExtensionFlag(['bex_A', 'bex_B'])).toBe('--load-extension=/var/lib/pt-browser-ext/bex_A,/var/lib/pt-browser-ext/bex_B');
  });

  test('the install step unpacks root\'s files, writes the policy, and keeps the launch flags it finds', async () => {
    const d = mkdtempSync(join(tmpdir(), 'pt-ext-step-')); dirs.push(d);
    const root = join(d, 'ext'), flags = join(d, 'flags'), policy = join(d, 'policies/managed/pt-x.json');
    const e = parseExtension(zipOf());
    const id = 'bex_01KZ00000000000000000000AA';
    writeFileSync(join(d, 'b1'), packFiles(e.files));
    writeFileSync(flags, '--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic --load-extension=/old\n');
    const run = (bundle: string, base = '') => Bun.spawnSync(['node', '-e', INSTALL_JS, root, policy, '{"p":1}', flags, base, `--load-extension=${root}/${id}`, `${id}=${bundle}`]);
    const r = run(join(d, 'b1'));
    expect(JSON.parse(r.stdout.toString().trim())).toEqual({ ok: true, files: 2 });
    expect(readFileSync(join(root, id, 'cs.js'), 'utf8')).toContain('data-pt-ext');
    expect(statSync(join(root, id, 'cs.js')).mode & 0o777).toBe(0o644);
    expect(statSync(join(root, id)).mode & 0o777).toBe(0o755);
    expect(readFileSync(policy, 'utf8')).toBe('{"p":1}');
    // The proxy's switches stay; an earlier --load-extension is replaced, not added to.
    expect(readFileSync(flags, 'utf8')).toBe(`--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic --load-extension=${root}/${id}\n`);
    expect(existsSync(join(d, 'b1'))).toBe(false);
    // No flags file: it starts from the env's switches it is given.
    rmSync(flags);
    writeFileSync(join(d, 'b2'), packFiles(e.files));
    run(join(d, 'b2'), '--disable-quic');
    expect(readFileSync(flags, 'utf8')).toBe(`--disable-quic --load-extension=${root}/${id}\n`);
    // A bundle with a name that leaves the folder is refused in the guest too (never written).
    writeFileSync(join(d, 'b3'), packFiles(new Map([['../escape.js', Buffer.from('x')]])));
    expect(JSON.parse(run(join(d, 'b3')).stdout.toString().trim())).toEqual({ ok: false, error: 'bad file name' });
    expect(readdirSync(d)).not.toContain('escape.js');
    expect(existsSync(join(root, 'escape.js'))).toBe(false);
  });

  test('the step\'s argv carries the policy for the extensions\' IDs and their bundles', () => {
    const argv = installCmd([{ id: 'bex_A', chrome_id: 'idA' }, { id: 'bex_B', chrome_id: 'idB' }], ['/tmp/a', '/tmp/b'], ['--disable-quic']);
    expect(argv.slice(0, 2)).toEqual(['node', '-e']);
    expect(argv.slice(3)).toEqual([
      EXTENSION_ROOT, EXTENSION_POLICY_FILE, JSON.stringify(extensionPolicy(['idA', 'idB'])), '/var/lib/pt-browser-launch/flags',
      '--disable-quic', '--load-extension=/var/lib/pt-browser-ext/bex_A,/var/lib/pt-browser-ext/bex_B', 'bex_A=/tmp/a', 'bex_B=/tmp/b',
    ]);
  });
});
