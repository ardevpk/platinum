// The create's wait for Chromium (cdpWait.ts), with its in-guest probe (image.ts cdpWaitCmd) run for
// real: against the guest's own CDP proxy (the program the supervisor writes) and a stand-in for
// Chromium's DevTools endpoint, with the probe's ports and paths pointed at this test's.
//
// The bench lane's browsers.proxy failure, reproduced: the proxy's fingerprint session (its
// "injector") opens a WebSocket on Chromium as Chromium answers; a create's restart (proxy.ts
// applyLaunch) killed that Chromium mid-handshake, and Node 22's WebSocket fires only `error` for
// such a handshake, never `close`, which was all the proxy waited for. Its session never opened
// again, it held every client for INJECTOR_WAIT_MS, and the create's 2 s clients never got through:
// 502 after 94 s. Here the stand-in refuses the session's first handshake (as Chromium does a path
// of the one it replaced, or as a killed one cuts it off: Node 22 fires the same lone `error` for a
// refused connect, a reset, a FIN, a 404 and a cut-off 101).

import { afterAll, afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_SUPERVISOR, CDP_HELD_MS, CDP_SEEN_MARK, RESTART_CDP_PROXY_CMD, cdpWaitCmd, guestFiles } from './image';
import { cdpWaitFailure, parseCdpSeen, waitForCdp, type CdpSeen, type GuestExec } from './cdpWait';
import { fingerprintEnv, fingerprintFor } from './fingerprint';

const dir = mkdtempSync(join(tmpdir(), 'cdp-wait-'));
const guest = guestFiles(BROWSER_SUPERVISOR);
writeFileSync(join(dir, 'cdp-proxy.js'), guest['cdp-proxy.js']);
writeFileSync(join(dir, 'stealth.cjs'), guest['stealth.cjs']);
const FP = fingerprintEnv(fingerprintFor('cdp-wait-test', { country: 'DE' })).PT_BROWSER_FP;

// Ports of our own: the guest's 3000 and 9222 may be taken where the test runs. Below Linux's
// ephemeral range (32768-60999), where an outgoing connection of a test beside this one could hold
// a port picked here; clear of the other browser tests' 21000-23000 and 26000-28000.
let nextPort = 29000 + Math.floor(Math.random() * 1500);
const ports = () => { nextPort += 2; return { P: nextPort, C: nextPort + 1 }; };

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) { try { cleanup.pop()!(); } catch { /* gone */ } } });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A guest of this test: the paths the probe reads, and whether it was restored or is restricted. */
function fakeGuest(name: string, { restored = false, restricted = false } = {}) {
  const d = join(dir, name);
  mkdirSync(join(d, 'proc'), { recursive: true });
  const g = { d, log: join(d, 'pt-app.log'), proc: join(d, 'proc'), warm: join(d, 'warm'), filter: join(d, 'cdp-filter.cjs') };
  writeFileSync(g.log, '[pt-browser] restored from the template image; starting a fresh Chromium\n');
  if (restored) writeFileSync(g.warm, '');
  if (restricted) writeFileSync(g.filter, 'module.exports = {};\n');
  return g;
}

/** The probe as the guest would run it, with its first statement (ports and paths) pointed here. */
function localProbe(cmd: string[], p: { P: number; C: number }, g: ReturnType<typeof fakeGuest>): string[] {
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  expect(cmd[3]).toBe('cdp-wait');
  const [first, ...rest] = cmd[4].split('\n');
  expect(first).toMatch(/^const P=3000,C=9222,LOG="\/var\/log\/pt-app\.log",PROC="\/proc",WARM="\/run\/pt-browser\/warm",FILTER="[^"]+";$/);
  const mine = `const P=${p.P},C=${p.C},LOG=${JSON.stringify(g.log)},PROC=${JSON.stringify(g.proc)},WARM=${JSON.stringify(g.warm)},FILTER=${JSON.stringify(g.filter)};`;
  return [cmd[0], cmd[1], cmd[2], cmd[3], [mine, ...rest].join('\n')];
}

/** execInvm for this test's guest: the probe runs here; the proxy restart restarts `proxy`. */
function localExec(p: { P: number; C: number }, g: ReturnType<typeof fakeGuest>, proxy?: { restart: () => Promise<void> }) {
  const calls = { probes: [] as { code: number; seen: CdpSeen | null }[], restarts: 0 };
  const exec: GuestExec = async (cmd, timeoutMs) => {
    if (Bun.deepEquals(cmd, RESTART_CDP_PROXY_CMD)) { calls.restarts++; await proxy?.restart(); return { exit_code: 0, stdout: '' }; }
    const child = Bun.spawn(localProbe(cmd, p, g), { stdout: 'pipe', stderr: 'inherit' });
    const timer = setTimeout(() => child.kill(9), timeoutMs);
    const stdout = await new Response(child.stdout).text();
    const code = await child.exited;
    clearTimeout(timer);
    calls.probes.push({ code, seen: parseCdpSeen(stdout) });
    return { exit_code: code, stdout };
  };
  return { exec, calls };
}

/** Chromium's DevTools endpoint: its version over HTTP, and its browser target over a WebSocket that
 *  answers every command (Browser.getVersion with the product). Refuses the first `refuse` upgrades. */
function standInChromium(port: number, refuse = 0) {
  const target = '/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666';
  const seen = { refused: 0, methods: [] as string[] };
  const server = Bun.serve({
    port, hostname: '127.0.0.1',
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === '/json/version') {
        return Response.json({ Browser: 'Chrome/155.0.8059.84', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${port}${target}` });
      }
      if (path === target) {
        if (refuse > 0) { refuse--; seen.refused++; return new Response('No such target id', { status: 404 }); }
        if (srv.upgrade(req)) return undefined;
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(ws, m) {
        const x = JSON.parse(String(m));
        seen.methods.push(x.method);
        ws.send(JSON.stringify({ id: x.id, result: x.method === 'Browser.getVersion' ? { protocolVersion: '1.3', product: 'Chrome/155.0.8059.84' } : {} }));
      },
    },
  });
  cleanup.push(() => server.stop(true));
  return seen;
}

/** The guest's CDP proxy, run by node as the supervisor runs it; `restart` does what the supervisor
 *  does when it exits (start it again). */
function guestProxy(p: { P: number; C: number }, g: ReturnType<typeof fakeGuest>) {
  const start = () => Bun.spawn(['node', join(dir, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'ignore',
    env: {
      ...process.env, PT_PROXY_PORT: String(p.P), PT_CHROMIUM_PORT: String(p.C), PT_BROWSER_FP: FP,
      PT_BROWSER_FP_FILE: join(g.d, 'no-launch-fp'), PT_CDP_FILTER_FILE: join(g.d, 'no-filter'),
    },
  });
  let child = start();
  cleanup.push(() => child.kill(9));
  return {
    restart: async () => { child.kill(9); await child.exited; child = start(); },
  };
}

/** A CDP proxy stuck as the lane's was: it takes every upgrade and never answers it. */
function holdingProxy(port: number) {
  const held: net.Socket[] = [];
  const server = net.createServer((s) => { held.push(s); s.on('error', () => {}); }).listen(port, '127.0.0.1');
  cleanup.push(() => { for (const s of held) s.destroy(); server.close(); });
}

async function until(f: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await Bun.sleep(25); }
  return false;
}
const listening = (port: number) => new Promise<boolean>((ok) => {
  const s = net.connect(port, '127.0.0.1').on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
});

test('the probe is a CDP client through the clients\' port and parses, its ports and paths first', () => {
  const cmd = cdpWaitCmd(15);
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  // A held capture guest is released first, as by every probe (image.ts RELEASE_HOLD).
  expect(cmd[2]).toStartWith('[ -p /run/pt-browser/go ] && timeout 1 sh -c');
  expect(cmd[2]).toEndWith('exec node -e "$1"');
  expect(cmd[4]).toContain('new WebSocket("ws://127.0.0.1:"+P+"/")');
  expect(cmd[4]).toContain('const S=15,HELD=4000,EXITS=3,');
  expect(() => new Function(cmd[4])).not.toThrow();
  expect(cdpWaitCmd(0.2)[4]).toContain('const S=1,');
});

test('a guest CDP proxy whose fingerprint session lost its handshake lets the create through within seconds, session on', async () => {
  const p = ports();
  const g = fakeGuest('lane');
  const chromium = standInChromium(p.C, 1);
  const proxy = guestProxy(p, g);
  // The session's first try is the one refused: from here the proxy as shipped before this change
  // held every client for good.
  expect(await until(() => chromium.refused === 1, 5000)).toBe(true);
  expect(await until(() => listening(p.P), 5000)).toBe(true);
  const { exec, calls } = localExec(p, g, proxy);
  const logged: string[] = [];
  const t0 = Date.now();
  await waitForCdp(exec, t0 + 30_000, { log: (m) => logged.push(m) });
  const tookMs = Date.now() - t0;
  // Was 90 s and a 502. The proxy shipped here opens its session again by itself (its retry on the
  // handshake's lone `error`), so the create's fallback, a proxy restart, is never needed: the first
  // probe gets through. The fallback itself is the next test's.
  expect(tookMs).toBeLessThan(CDP_HELD_MS);
  expect(calls.restarts).toBe(0);
  expect(calls.probes.map((x) => x.code)).toEqual([0]);
  expect(logged).toEqual([]);
  // The browser is handed out with its fingerprint session on Chromium.
  expect(chromium.methods).toContain('Target.setAutoAttach');
  expect(chromium.methods).toContain('Browser.getVersion');
  console.log(`[cdp-wait test] through in ${tookMs} ms, ${calls.restarts} proxy restart(s), probes ${JSON.stringify(calls.probes.map((x) => x.code))}`);
}, 40_000);

test('the create calls a proxy held only after the proxy\'s own session try could have ended', () => {
  // One mechanism in two steps (cdpWait.ts): the proxy drops a session try that hangs after
  // INJECTOR_TRY_MS and makes it again; the create restarts a proxy held for CDP_HELD_MS, and fails
  // when the restarted one is held that long again. The first must end before the second starts.
  // The shipped bundle is minified: its source, guest/cdp-proxy.cjs, names them.
  const src = readFileSync(join(import.meta.dir, 'guest', 'cdp-proxy.cjs'), 'utf8');
  const num = (name: string) => { const m = new RegExp(`^const ${name} = (\\d+);$`, 'm').exec(src); expect(m).not.toBeNull(); return Number(m![1]); };
  const tryMs = num('INJECTOR_TRY_MS');
  expect(tryMs).toBeLessThan(num('INJECTOR_WAIT_MS'));
  expect(CDP_HELD_MS).toBeGreaterThan(tryMs);
});

test('a proxy that holds every client while Chromium answers is restarted once, then the create fails at once', async () => {
  const p = ports();
  const g = fakeGuest('held');
  standInChromium(p.C);
  holdingProxy(p.P);
  const { exec, calls } = localExec(p, g, { restart: async () => {} });
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 60_000).catch((e) => e as Error);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(cdpWaitFailure(null, 'held', 0));
  expect(calls.restarts).toBe(1);
  expect(calls.probes.map((x) => x.code)).toEqual([3, 3]);
  // Two probes of about CDP_HELD_MS each, not the 60 s deadline.
  expect(Date.now() - t0).toBeLessThan(15_000);
}, 30_000);

test('a restricted browser\'s held clients are its filter proving the policy: no proxy restart', async () => {
  const p = ports();
  const g = fakeGuest('restricted', { restricted: true });
  standInChromium(p.C);
  holdingProxy(p.P);
  const { exec, calls } = localExec(p, g, { restart: async () => {} });
  const err = await waitForCdp(exec, Date.now() + 5_000).catch((e) => e as Error);
  expect(calls.restarts).toBe(0);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint in time (Chromium answers on its own port, but the CDP proxy refused every client)');
}, 20_000);

test('a Chromium that exits as it starts fails the create within seconds, with its exit and last line', async () => {
  const p = ports();
  const g = fakeGuest('crash');
  // The supervisor's loop over a Chromium that dies at once (image.ts supervisor: exit, 1 s pause).
  const loop = setInterval(() => appendFileSync(g.log,
    '[1204/085038.123456:FATAL:zygote_host_impl_linux.cc(127)] No usable sandbox!\n[pt-browser] Chromium exited (1); starting it again\n'), 300);
  cleanup.push(() => clearInterval(loop));
  const { exec, calls } = localExec(p, g);
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 90_000).catch((e) => e as Error);
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(calls.probes).toHaveLength(1);
  expect(calls.probes[0].code).toBe(4);
  expect((err as Error).message).toMatch(/^Chromium exits as it starts; Chromium exited [3-9] times, the last with status 1; Chromium's last line: \[1204\/085038\.123456:FATAL:zygote_host_impl_linux\.cc\(127\)\] No usable sandbox!$/);
}, 20_000);

test('a restored guest whose Chromium never answers fails at its own deadline; a cold boot keeps the whole one', async () => {
  const p = ports();
  const warm = fakeGuest('restored', { restored: true });
  const a = localExec(p, warm);
  let t0 = Date.now();
  let err = await waitForCdp(a.exec, t0 + 60_000, { restoredTimeoutMs: 3_000, probeWaitMs: 1_000 }).catch((e) => e as Error);
  // The first probe says the guest is restored; the wait ends at its own deadline, not the 60 s.
  expect(Date.now() - t0).toBeGreaterThanOrEqual(3_000);
  expect(Date.now() - t0).toBeLessThan(6_000);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint within 3 s of its start (no Chromium process runs)');
  expect(a.calls.probes.at(-1)!.seen).toMatchObject({ restored: true, own: false, chromium: false, state: 'absent' });

  const cold = fakeGuest('cold');
  const b = localExec(p, cold);
  t0 = Date.now();
  err = await waitForCdp(b.exec, t0 + 4_000, { restoredTimeoutMs: 1_000, probeWaitMs: 1_000 }).catch((e) => e as Error);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(3_900);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint in time (no Chromium process runs)');
}, 40_000);

test('the wait, step by step: a held proxy restarted once; a guest that never answers; what the probe printed', async () => {
  const seen = (s: Partial<CdpSeen>): string => `${CDP_SEEN_MARK}${JSON.stringify({ own: true, chromium: true, exits: 0, exit: '', said: '', restored: true, restricted: false, ...s })}\n`;
  const ok = '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n';
  const scripted = (answers: ({ exit_code: number; stdout: string } | Error)[]) => {
    const calls: string[] = [];
    const exec: GuestExec = async (cmd) => {
      if (Bun.deepEquals(cmd, RESTART_CDP_PROXY_CMD)) { calls.push('restart'); return { exit_code: 0, stdout: '' }; }
      calls.push('probe');
      const a = answers.shift() ?? new Error('no more');
      if (a instanceof Error) throw a;
      return a;
    };
    return { exec, calls };
  };
  // Held, the proxy restarted, then through.
  let s = scripted([{ exit_code: 3, stdout: seen({ state: 'held' }) }, { exit_code: 0, stdout: ok }]);
  await waitForCdp(s.exec, Date.now() + 60_000);
  expect(s.calls).toEqual(['probe', 'restart', 'probe']);
  // An exec that fails outright (the guest agent not up yet) is tried again until the deadline.
  s = scripted([new Error('exec failed'), new Error('exec failed')]);
  const err = await waitForCdp(s.exec, Date.now() + 300).catch((e) => e as Error);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint in time (the guest did not answer the probe)');
  // A line that is not the probe's is not read as one.
  expect(parseCdpSeen('PT_CDP {not json\n')).toBeNull();
  expect(parseCdpSeen('noise\n' + seen({ state: 'starting', own: false }))).toMatchObject({ state: 'starting', own: false });
  expect(cdpWaitFailure({ ...parseCdpSeen(seen({ state: 'starting', own: false, exits: 1, exit: '137' }))! }, 'deadline', 0))
    .toBe('Chromium did not answer on its CDP endpoint in time (its process runs, but its DevTools port does not answer; Chromium exited 1 time, the last with status 137)');
});
