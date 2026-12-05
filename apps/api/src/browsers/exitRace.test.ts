// The exit race (exitRace.ts): the probe opens what Chromium's first connection opens through a
// residential exit (a CONNECT, then TLS with the target over it), and the race keeps the session
// whose probe finished first, closing the others at that moment. Driven here through local
// stand-ins: HTTP CONNECT proxies with a chosen delay or answer, in front of a real TLS server.
//
// Run: cd apps/api && bun test src/browsers/exitRace.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import net from 'node:net';
import tls from 'node:tls';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_RACE_CANDIDATES, EXIT_RACE_HOLD_MS, probeExit, raceExits, startExitRace } from './exitRace';
import { exitRaceSessionKey } from '../residentialProxy';

let dir = '', ca = '', tlsServer: tls.Server, tlsPort = 0;
const target = { host: 'localhost', port: 0 };

type Proxy = { url: string; heads: string[]; closed: number; open: number; close: () => void };
/** A CONNECT proxy that answers `answer` after `delayMs` (or never, with 'stall'), then relays to the TLS server. */
async function proxy(delayMs: number, answer: 200 | 407 | 502 | 'stall' = 200, auth = 'u:p'): Promise<Proxy> {
  const p: Proxy = { url: '', heads: [], closed: 0, open: 0, close: () => {} };
  const srv = net.createServer((c) => {
    p.open++;
    c.on('close', () => { p.closed++; });
    c.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      c.off('data', onData);
      p.heads.push(buf.subarray(0, end).toString());
      if (answer === 'stall') return;
      setTimeout(() => {
        if (c.destroyed) return;
        if (answer !== 200) { c.end(`HTTP/1.1 ${answer} No\r\nContent-Length: 0\r\n\r\n`); return; }
        const up = net.connect({ host: '127.0.0.1', port: tlsPort }, () => {
          c.write('HTTP/1.1 200 Connection established\r\n\r\n');
          c.pipe(up); up.pipe(c);
        });
        up.on('error', () => c.destroy());
        c.on('close', () => up.destroy());
      }, delayMs);
    };
    c.on('data', onData);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const at = auth.indexOf(':'), user = auth.slice(0, at), pass = auth.slice(at + 1);
  p.url = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  p.close = () => srv.close();
  return p;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'exit-race-'));
  const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')]);
  if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
  ca = readFileSync(join(dir, 'cert.pem'), 'utf8');
  tlsServer = tls.createServer({ key: readFileSync(join(dir, 'key.pem')), cert: ca }, (s) => { s.on('error', () => {}); });
  await new Promise<void>((r) => tlsServer.listen(0, '127.0.0.1', r));
  tlsPort = (tlsServer.address() as net.AddressInfo).port;
  target.port = 443;
});
afterAll(() => { tlsServer?.close(); rmSync(dir, { recursive: true, force: true }); });

const trust = () => ({ ca });

describe('probeExit', () => {
  test('a CONNECT to the target with the grant\'s credentials, then a checked TLS handshake: resolves its time', async () => {
    const p = await proxy(50, 200, 'us@r:p:ss/w');
    const ms = await probeExit(p.url, target, 5000, undefined, trust());
    expect(ms).toBeGreaterThanOrEqual(45);
    expect(ms).toBeLessThan(3000);
    expect(p.heads[0]).toStartWith('CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n');
    expect(p.heads[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from('us@r:p:ss/w').toString('base64')}`);
    p.close();
  });

  test('a refused CONNECT, an untrusted certificate, a stall and an abort each reject, and close the connection', async () => {
    const refused = await proxy(0, 502);
    await expect(probeExit(refused.url, target, 5000, undefined, trust())).rejects.toThrow(/answered 502/);
    const auth = await proxy(0, 407);
    await expect(probeExit(auth.url, target, 5000, undefined, trust())).rejects.toThrow(/answered 407/);
    const ok = await proxy(0);
    await expect(probeExit(ok.url, target, 5000)).rejects.toThrow(); // no test CA: the certificate is checked
    const stall = await proxy(0, 'stall');
    const t0 = Date.now();
    await expect(probeExit(stall.url, target, 300, undefined, trust())).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(2000);
    const ac = new AbortController();
    const pending = probeExit(stall.url, target, 10_000, ac.signal, trust());
    setTimeout(() => ac.abort(), 100);
    await expect(pending).rejects.toThrow(/aborted/);
    await Bun.sleep(100);
    expect(stall.closed).toBe(stall.open);
    for (const p of [refused, auth, ok, stall]) p.close();
  });

  test('a URL that is not http://host:port is refused before any dial', async () => {
    await expect(probeExit('socks5://127.0.0.1:1', target, 1000)).rejects.toThrow(/unusable/);
    await expect(probeExit('not a url', target, 1000)).rejects.toThrow(/unusable/);
  });
});

describe('raceExits', () => {
  test('the session whose handshake finishes first wins, at that moment, and the slower one is closed', async () => {
    const slow = await proxy(1200), fast = await proxy(30);
    const t0 = Date.now();
    const w = await raceExits([{ key: 'aaaaaaaaaaaaaaaa', url: slow.url }, { key: 'bbbbbbbbbbbbbbbb', url: fast.url }],
      { target, budgetMs: 5000, probe: (u, t, ms, sig) => probeExit(u, t, ms, sig, trust()) });
    expect(w?.key).toBe('bbbbbbbbbbbbbbbb');
    expect(w?.index).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1000);
    await Bun.sleep(100);
    expect(slow.closed).toBe(slow.open); // aborted when the other won, not left to finish
    slow.close(); fast.close();
  });

  test('a failed candidate is passed over; none at all, or none within the budget, is no winner', async () => {
    const bad = await proxy(0, 502), good = await proxy(200);
    const probe = (u: string, t: typeof target, ms: number, sig: AbortSignal) => probeExit(u, t, ms, sig, trust());
    expect((await raceExits([{ key: 'a'.repeat(16), url: bad.url }, { key: 'b'.repeat(16), url: good.url }], { target, budgetMs: 5000, probe }))?.key).toBe('b'.repeat(16));
    expect(await raceExits([{ key: 'a'.repeat(16), url: bad.url }], { target, budgetMs: 5000, probe })).toBeNull();
    const stall = await proxy(0, 'stall');
    const t0 = Date.now();
    expect(await raceExits([{ key: 'a'.repeat(16), url: stall.url }], { target, budgetMs: 250, probe })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(await raceExits([], { target, probe })).toBeNull();
    for (const p of [bad, good, stall]) p.close();
  });
});

describe('startExitRace', () => {
  const BRW = 'brw_01KZ00000000000000000000AA';
  const on = () => true;
  const yes = async () => true;
  const plan = (_org: string, _country: string | null, keys: string[]) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) });

  test('only a managed-proxy browser without a profile, of an org that has the race', () => {
    expect(startExitRace('org_a', BRW, { country: 'US' }, null, { enabled: () => false, candidates: plan })).toBeNull();
    expect(startExitRace('org_a', BRW, null, null, { enabled: on, candidates: plan })).toBeNull();
    expect(startExitRace('org_a', BRW, { country: 'US' }, 'bpf_01KZ00000000000000000000AA', { enabled: on, candidates: plan })).toBeNull();
    expect(startExitRace('org_a', BRW, { country: 'US' }, null, { enabled: on, candidates: () => null })).toBeNull();
  });

  test('races the browser\'s own candidate sessions, in the proxy\'s country, and records the winner with its provider', async () => {
    let asked: { country: string | null; keys: string[] } | null = null;
    const recorded: unknown[] = [];
    const race = startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, now: () => 1_000,
      candidates: (o, country, keys) => { asked = { country, keys }; return plan(o, country, keys); },
      race: async (c) => ({ key: c[1].key, index: 1, ms: 321 }),
      record: async (sid, won) => { recorded.push([sid, won]); return true; },
    })!;
    expect(race.until).toBe(1_000 + EXIT_RACE_HOLD_MS);
    expect(asked!.country).toBe('us');
    expect(asked!.keys).toEqual(Array.from({ length: EXIT_RACE_CANDIDATES }, (_, i) => exitRaceSessionKey(BRW, i)));
    expect(new Set(asked!.keys).size).toBe(EXIT_RACE_CANDIDATES);
    await race.settle('sbx_a');
    expect(recorded).toEqual([['sbx_a', { key: exitRaceSessionKey(BRW, 1), provider: 'iproyal' }]]);
  });

  test('an org the residential gates refuse races nothing, and its race ends with no winner', async () => {
    let raced = 0;
    const recorded: unknown[] = [];
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: async () => false, candidates: plan,
      race: async () => { raced++; return null; }, record: async (sid, won) => { recorded.push([sid, won]); return true; },
    })!.settle('sbx_a');
    expect(raced).toBe(0);
    expect(recorded).toEqual([['sbx_a', null]]);
  });

  test('no winner records the end of the race only, and a race that throws counts as no winner', async () => {
    const recorded: unknown[] = [];
    const record = async (sid: string, won: unknown) => { recorded.push([sid, won]); return true; };
    await startExitRace('org_a', BRW, { country: null }, null, { enabled: on, allowed: yes, candidates: plan, race: async () => null, record })!.settle('sbx_a');
    await startExitRace('org_a', BRW, { country: null }, null, { enabled: on, allowed: yes, candidates: plan, race: async () => { throw new Error('x'); }, record })!.settle('sbx_b');
    expect(recorded).toEqual([['sbx_a', null], ['sbx_b', null]]);
  });
});
