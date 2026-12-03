// Full-profile archives (browsers/profileArchive.ts): what is refused on the way in, what is never
// kept, the Chromium downgrade rule, and the seal. Pure: no database, no guest.

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  ArchiveError, PRUNED, archiveAad, archiveLimits, checkedPath, compareChromiumVersions, decryptStream, encryptStream,
  inspectArchive, newDataKey, openDataKey, prunePatterns, prunedBy, refuseDowngrade, sealDataKey, sealedSize,
  type ArchiveLimits,
} from './profileArchive';
import { secretsKeyId } from '../secrets';
import { tar, zst, userDataDir, type TarEntry } from '../test/profileArchiveFixture';


const PROFILE: TarEntry[] = userDataDir();
const LIMITS: ArchiveLimits = { maxArchiveBytes: 1 << 20, maxUnpackedBytes: 4 << 20, maxEntries: 100, versionsKept: 3 };

async function refusal(bytes: Uint8Array, limits = LIMITS, chunk = 4096): Promise<ArchiveError> {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += chunk) parts.push(bytes.subarray(i, i + chunk));
  try { await inspectArchive(parts, limits); } catch (e) { if (e instanceof ArchiveError) return e; throw e; }
  throw new Error('the archive was accepted');
}

describe('an archive on the way in', () => {
  test('a Chromium user-data-dir passes, with its Chromium version, counts and digest', async () => {
    const bytes = zst(tar(PROFILE));
    const facts = await inspectArchive([bytes.subarray(0, 7), bytes.subarray(7)], LIMITS);
    expect(facts.chromiumVersion).toBe('155.0.8059.84');
    expect(facts.files).toBe(4);
    expect(facts.dirs).toBe(4);
    expect(facts.pruned).toBe(0);
    expect(facts.archiveBytes).toBe(bytes.length);
    expect(facts.unpackedBytes).toBe(tar(PROFILE).length);
    expect(facts.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  test('a path that leaves the profile directory is refused: .., nested .., absolute', async () => {
    for (const name of ['../evil', './Default/../../evil', 'Default/IndexedDB/../../../etc/cron.d/x', '/etc/passwd']) {
      const e = await refusal(zst(tar([...PROFILE, { name, body: 'x' }])));
      expect(e.status).toBe(400);
      expect(e.code).toBe('archive_invalid');
      expect(e.message).toMatch(/leaves the profile directory|absolute path/);
    }
    // The same through a pax path and a GNU long name, which override the header's own name.
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/ok', body: 'x', pax: { path: '../../evil' } }])))).message).toMatch(/leaves/);
    expect((await refusal(zst(tar([...PROFILE, { name: `Default/${'a'.repeat(120)}/../../../../evil`, body: 'x', gnuLong: true }])))).message).toMatch(/leaves/);
  });

  test('links are refused, symbolic or hard, wherever they point; a running Chromium\'s Singleton links are tolerated', async () => {
    for (const [type, link] of [['2', '/etc/shadow'], ['2', '../../outside'], ['2', 'Cookies'], ['1', 'Default/Cookies']]) {
      const e = await refusal(zst(tar([...PROFILE, { name: 'Default/link', type, link }])));
      expect(e.code).toBe('archive_invalid');
      expect(e.message).toMatch(type === '2' ? /symbolic link/ : /hard link/);
    }
    const facts = await inspectArchive([zst(tar([...PROFILE, { name: './SingletonLock', type: '2', link: 'host-1234' }, { name: './SingletonSocket', type: '2', link: '/tmp/x/s' }]))], LIMITS);
    expect(facts.pruned).toBe(2);
    // Only at the top: a link named like one deeper down is still a link.
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/SingletonLock', type: '2', link: '/etc' }])))).message).toMatch(/symbolic link/);
  });

  test('device files, FIFOs, sparse files and setuid files are refused', async () => {
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/mem', type: '3' }])))).message).toMatch(/device file/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/sda', type: '4' }])))).message).toMatch(/device file/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/pipe', type: '6' }])))).message).toMatch(/FIFO/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/sparse', type: 'S' }])))).message).toMatch(/sparse/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/sh', body: '#!/bin/sh', mode: 0o4755 }])))).message).toMatch(/setuid/);
  });

  test('size caps: the compressed archive, what it unpacks to (a zstd bomb), and the entry count', async () => {
    const big = randomBytes(1_200_000);
    const over = await refusal(zst(tar([...PROFILE, { name: 'Default/noise', body: big }])), { ...LIMITS, maxUnpackedBytes: 64 << 20 });
    expect([over.status, over.code]).toEqual([413, 'payload_too_large']);
    expect(over.message).toMatch(/over the 1048576 bytes/);

    // 64 MiB of zeros compresses to a few KiB and is cut off once it passes 4 MiB unpacked.
    const bomb = zst(tar([...PROFILE, { name: 'Default/zeros', body: new Uint8Array(64 << 20) }]));
    expect(bomb.length).toBeLessThan(LIMITS.maxArchiveBytes);
    const unpacked = await refusal(bomb);
    expect([unpacked.status, unpacked.code]).toEqual([413, 'payload_too_large']);
    expect(unpacked.message).toMatch(/unpacks to more than the 4194304 bytes/);

    const many = Array.from({ length: 101 }, (_, i) => ({ name: `Default/f${i}`, body: 'x' }));
    expect((await refusal(zst(tar([...PROFILE, ...many])))).message).toMatch(/more than 100 entries/);
  });

  test('not a tar.zst, or not a profile: each says what to do', async () => {
    expect((await refusal(tar(PROFILE))).message).toMatch(/not zstd-compressed/);
    expect((await refusal(gzipSync(tar(PROFILE)))).message).toMatch(/it is gzip/);
    expect((await refusal(zst(tar(PROFILE.filter((e) => e.name !== './Last Version'))))).message).toMatch(/Last Version/);
    expect((await refusal(zst(tar([...PROFILE.filter((e) => e.name !== './Last Version'), { name: 'Last Version', body: 'banana' }])))).message).toMatch(/Last Version/);
    expect((await refusal(zst(tar([{ name: 'Local State', body: '{}' }, { name: 'Last Version', body: '155.0.8059.84' }])))).message).toMatch(/no Default\//);
    const nested = PROFILE.filter((e) => e.name !== './').map((e) => ({ ...e, name: e.name.replace('./', 'user-data/') }));
    expect((await refusal(zst(tar(nested)))).message).toMatch(/one top-level directory \("user-data"\).*tar -C <dir> -cf - \./);
  });

  test('a corrupt header and a cut-off archive are refused', async () => {
    const t = tar(PROFILE);
    const bad = Buffer.from(t);
    bad[512 + 10] ^= 0xff;
    expect((await refusal(zst(bad))).message).toMatch(/checksum/);
    expect((await refusal(zst(t.subarray(0, 512 * 6 + 100)))).message).toMatch(/middle of a file/);
  });

  test('a long path in a pax header is read whole', async () => {
    const long = `Default/IndexedDB/${'d'.repeat(150)}/000003.log`;
    const facts = await inspectArchive([zst(tar([...PROFILE, { name: 'short', body: 'x', pax: { path: long } }]))], LIMITS);
    expect(facts.files).toBe(5);
    expect(checkedPath('./Default//IndexedDB/./x')).toBe('Default/IndexedDB/x');
  });
});

describe('what a profile archive never keeps', () => {
  test('caches, crash reports, components and lock files are dropped at any depth; the stores a login lives in are kept', () => {
    for (const p of ['Default/Cache/Cache_Data/f_000001', 'Default/Code Cache/js/index', 'Default/GPUCache/data_0', 'GPUPersistentCache/index', 'ShaderCache/data_1',
      'GrShaderCache/x', 'GraphiteDawnCache/x', 'Default/DawnWebGPUCache/x', 'Crashpad/settings.dat', 'BrowserMetrics/x.pma',
      'SingletonLock', 'SingletonCookie', 'Default/Local Storage/leveldb/LOCK', 'Default/IndexedDB/a.indexeddb.leveldb/LOCK',
      'component_crx_cache/x', 'Default/blob_storage/uuid/x', '.org.chromium.Chromium.aBc12']) {
      expect([p, prunedBy(p)]).toEqual([p, expect.any(String)]);
    }
    for (const p of ['Local State', 'Last Version', 'Default/Cookies', 'Default/Login Data', 'Default/Web Data', 'Default/Preferences',
      'Default/Local Storage/leveldb/000003.log', 'Default/IndexedDB/https_x_0.indexeddb.leveldb/000003.log',
      'Default/IndexedDB/https_x_0.indexeddb.blob/1/00/1', 'Default/Service Worker/Database/MANIFEST-000001',
      'Default/Service Worker/ScriptCache/index', 'Default/Session Storage/000003.log', 'Default/TransportSecurity', 'Default/Extensions/abc/1.0/manifest.json']) {
      expect([p, prunedBy(p)]).toEqual([p, null]);
    }
    expect(PRUNED).toContain('Cache');
  });

  test('the Cache API storage goes unless a save keeps it; registrations and scripts stay either way', () => {
    expect(prunedBy('Default/Service Worker/CacheStorage/abc/index', prunePatterns())).toBe('CacheStorage');
    expect(prunedBy('Default/WebStorage/1/CacheStorage/x', prunePatterns())).toBe('CacheStorage');
    expect(prunedBy('Default/Service Worker/CacheStorage/abc/index', prunePatterns(true))).toBeNull();
    expect(prunedBy('Default/Service Worker/ScriptCache/index', prunePatterns())).toBeNull();
  });
});

describe('the Chromium that wrote a profile', () => {
  test('a profile never loads into an older Chromium', () => {
    expect(compareChromiumVersions('155.0.8059.84', '155.0.8059.84')).toBe(0);
    expect(compareChromiumVersions('155.0.8059.84', '155.0.8059.100')).toBeLessThan(0);
    expect(compareChromiumVersions('156.0.1.0', '155.9.9999.99')).toBeGreaterThan(0);
    expect(() => refuseDowngrade('155.0.8059.84', '155.0.8059.84')).not.toThrow();
    expect(() => refuseDowngrade('154.0.7000.1', '155.0.8059.84')).not.toThrow();
    let e: unknown;
    try { refuseDowngrade('159.0.8154.6', '155.0.8059.84'); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(ArchiveError);
    expect([(e as ArchiveError).status, (e as ArchiveError).code]).toEqual([409, 'profile_chromium_newer']);
    expect((e as ArchiveError).message).toMatch(/Chromium 159\.0\.8154\.6, newer than this browser's Chromium 155\.0\.8059\.84/);
  });
});

describe('the seal', () => {
  const pipe = async (data: Uint8Array, t: TransformStream<Uint8Array, Uint8Array>, chunk = 7777) => {
    const parts: Uint8Array[] = [];
    for (let i = 0; i < data.length; i += chunk) parts.push(data.subarray(i, i + chunk));
    const out = new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }).pipeThrough(t));
    return new Uint8Array(await out.arrayBuffer());
  };
  const SEG = 4096;
  const plain = new Uint8Array(3 * SEG + 123).map((_, i) => (i * 31) & 0xff);

  test('round trip under the version\'s AAD, at any length, the stored size as computed', async () => {
    const key = newDataKey();
    const aad = archiveAad('org_a', 'bpf_1', 3);
    for (const n of [0, 1, SEG, 2 * SEG, plain.length]) {
      const sealed = await pipe(plain.subarray(0, n), encryptStream(key, aad, SEG));
      expect(sealed.length).toBe(sealedSize(n, SEG));
      expect(Buffer.from(await pipe(sealed, decryptStream(key, aad)))).toEqual(Buffer.from(plain.subarray(0, n)));
    }
  });

  test('another org, profile or version does not open it; nor does a changed, cut or reordered object', async () => {
    const key = newDataKey();
    const sealed = await pipe(plain, encryptStream(key, archiveAad('org_a', 'bpf_1', 3), SEG));
    for (const aad of [archiveAad('org_b', 'bpf_1', 3), archiveAad('org_a', 'bpf_2', 3), archiveAad('org_a', 'bpf_1', 2)]) {
      await expect(pipe(sealed, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    }
    const aad = archiveAad('org_a', 'bpf_1', 3);
    const flipped = Buffer.from(sealed); flipped[100] ^= 1;
    await expect(pipe(flipped, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    // Cut at a segment boundary: what is left would decrypt, but its last segment is not marked last.
    const cut = sealed.subarray(0, 19 + 2 * (SEG + 16));
    await expect(pipe(cut, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    const s1 = sealed.subarray(19, 19 + SEG + 16), s2 = sealed.subarray(19 + SEG + 16, 19 + 2 * (SEG + 16));
    const swapped = Buffer.concat([sealed.subarray(0, 19), s2, s1, sealed.subarray(19 + 2 * (SEG + 16))]);
    await expect(pipe(swapped, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    await expect(pipe(sealed, decryptStream(newDataKey(), aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
  });

  test('the data key is sealed with the secrets keyring under the same AAD, and names the keyring key', () => {
    const key = newDataKey();
    const aad = archiveAad('org_a', 'bpf_1', 1);
    const sealed = sealDataKey(key, aad);
    expect(sealed.kid).toMatch(/^[0-9a-f]{16}$/);
    expect(sealed.kid).toBe(secretsKeyId());
    expect(sealed.dek.v).toBe(2);
    expect(JSON.stringify(sealed)).not.toContain(key.toString('base64'));
    expect(openDataKey(sealed.dek, aad).equals(key)).toBe(true);
    expect(() => openDataKey(sealed.dek, archiveAad('org_a', 'bpf_1', 2))).toThrow();
    expect(() => openDataKey(sealed.dek, archiveAad('org_b', 'bpf_1', 1))).toThrow();
  });
});

test('limits: defaults, and each one configurable', () => {
  expect(archiveLimits({})).toEqual({ maxArchiveBytes: 256 << 20, maxUnpackedBytes: 1024 << 20, maxEntries: 200_000, versionsKept: 3 });
  expect(archiveLimits({ PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES: '1000', PT_BROWSER_PROFILE_UNPACKED_MAX_BYTES: '2000', PT_BROWSER_PROFILE_VERSIONS: '5', PT_BROWSER_PROFILE_MAX_ENTRIES: 'x' }))
    .toEqual({ maxArchiveBytes: 1000, maxUnpackedBytes: 2000, maxEntries: 200_000, versionsKept: 5 });
});

test('the archives the giga check uploads are what it says: two usable profiles and one with a path outside', async () => {
  const src = readFileSync(join(import.meta.dir, '../../../../verify/giga/checks_browsers_full_profile.py'), 'utf8');
  const blob = (name: string) => Buffer.from(new RegExp(`${name} = base64\\.b64decode\\(\\s*"([A-Za-z0-9+/=]+)"\\)`).exec(src)![1], 'base64');
  for (const name of ['_ARCHIVE_A', '_ARCHIVE_B']) expect((await inspectArchive([blob(name)], LIMITS)).chromiumVersion).toBe('155.0.8059.84');
  expect((await refusal(blob('_ARCHIVE_TRAVERSAL'))).message).toMatch(/leaves the profile directory/);
});
