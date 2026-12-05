// The exit race (flags.browser_exit_race, limits.org_overrides[org].browserExitRace).
//
// A managed-proxy browser leaves through one residential exit for its whole session: the
// provider keeps one exit per session key (residentialProxy.ts residentialSessionKey). How
// fast that exit is decides how fast every page is, and it differs a lot from one exit to
// the next. Measured on Dev, 2026-12-05 (managed US, 39 fresh browsers, one create at a
// time): Chromium's first connection, CONNECT + TLS through the exit, took 0.36-15.8 s,
// p50 0.87 s, p90 1.6 s; one round trip through it took 107-707 ms; and an exit that was
// slow for the first page was slow for the next one (round trips of the first and a later
// origin correlate at 0.70). The tail is the provider: a CONNECT answered 504 after seconds
// and was tried again (host-agent "residential proxy answered 504"), or the first page failed
// with ERR_CONNECTION_CLOSED. Keeping the faster of two exits (emulated with two browsers,
// n = 9-10 per arm) took the first navigation's commit from p50 1717 to 1165 ms headless and
// 2107 to 1152 ms headful, and its p90 from 9085 to 2153 ms headful.
//
// So a create with the race on asks the provider for EXIT_RACE_CANDIDATES sessions at
// once, from the control plane, as soon as the create starts: through each it opens what
// Chromium's first connection opens, a CONNECT to EXIT_RACE_TARGET and a TLS handshake
// over it, and sends nothing more. The first session whose handshake completes is the
// browser's; the other connections are closed and their sessions never used again. The
// race runs beside the restore, so the create waits for nothing; the host's first grant of
// the sandbox waits for the winner (residentialGrants.ts settleExitRaces), at most until
// EXIT_RACE_HOLD_MS after the create began. A race with no winner leaves the browser on its
// own session, as with the race off.
//
// Not raced: a browser from a saved profile (its exit is the profile's, by design), a
// custom proxy, any create while no provider would grant a new session, and an org that may
// not use the residential proxy (the grant's own gates: budget, credit, payment).

import net from 'node:net';
import tls from 'node:tls';
import { browserExitRaceEnabled } from '../config';
import { creditGateBlockReason } from '../billingGate';
import { exitRaceCandidates, recordExitRace, residentialBudgetRefusal, residentialProxyPaidFor } from '../residentialGrants';
import { exitRaceSessionKey } from '../residentialProxy';

/** How many sessions a create races. Each costs one CONNECT and one TLS handshake (~6 KB). */
export const EXIT_RACE_CANDIDATES = 2;
/** What each candidate connects to: the exit lookup's own host (proxy.ts), which every
 *  managed create already reaches through its exit. Only the handshake: no request. */
export const EXIT_RACE_TARGET = { host: 'ipinfo.io', port: 443 } as const;
/** A candidate that has not finished its handshake by then is out. */
export const EXIT_RACE_BUDGET_MS = 2_500;
/** The race's deadline as the sandbox records it: a grant waits for the winner until then. */
export const EXIT_RACE_HOLD_MS = 3_000;
/** The longest CONNECT answer head read from the provider. */
const MAX_HEAD = 8192;

/**
 * Opens a CONNECT tunnel through the HTTP proxy at `proxyUrl` (http://user:pass@host:port,
 * the shape every provider grant has) to `target`, then a TLS handshake with the target over
 * it, certificate checked. Resolves the milliseconds from the dial to the finished handshake.
 * Rejects on a refused CONNECT, a failed handshake, the timeout or the abort. Always closes.
 * `trust` adds certificate authorities (tests only).
 */
export function probeExit(
  proxyUrl: string, target: { host: string; port: number }, timeoutMs: number, signal?: AbortSignal, trust?: { ca: string | Buffer },
): Promise<number> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(proxyUrl); } catch { reject(new Error('unusable proxy URL')); return; }
    if (u.protocol !== 'http:' || !u.hostname || !u.port) { reject(new Error('unusable proxy URL')); return; }
    const t0 = performance.now();
    const raw = net.connect({ host: u.hostname, port: Number(u.port) });
    let sec: tls.TLSSocket | null = null;
    let settled = false;
    const done = (err: Error | null, ms?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      sec?.destroy();
      raw.destroy();
      if (err) reject(err); else resolve(ms!);
    };
    const onAbort = () => done(new Error('aborted'));
    if (signal?.aborted) { done(new Error('aborted')); return; }
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => done(new Error('timed out')), timeoutMs);
    raw.on('error', (e) => done(e));
    raw.on('close', () => done(new Error('closed by the proxy')));
    raw.once('connect', () => {
      const authority = `${target.host}:${target.port}`;
      let head = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
      if (u.username) {
        let user: string, pass: string;
        try { user = decodeURIComponent(u.username); pass = decodeURIComponent(u.password); }
        catch { done(new Error('unusable proxy URL')); return; }
        head += `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}\r\n`;
      }
      raw.write(head + '\r\n');
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > MAX_HEAD) done(new Error('the proxy answer has no end'));
        return;
      }
      raw.off('data', onData);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(buf.subarray(0, end).toString('latin1'))?.[1];
      if (status !== '200') { done(new Error(`the proxy answered ${status ?? 'something else'}`)); return; }
      const rest = buf.subarray(end + 4);
      if (rest.length) raw.unshift(rest);
      raw.removeAllListeners('close');
      sec = tls.connect({ socket: raw, servername: target.host, ALPNProtocols: ['http/1.1'], ...(trust ? { ca: trust.ca } : {}) });
      sec.once('secureConnect', () => done(null, Math.round(performance.now() - t0)));
      sec.once('error', (e) => done(e));
      sec.once('close', () => done(new Error('closed during the handshake')));
    };
    raw.on('data', onData);
  });
}

export type ExitRaceWin = { key: string; index: number; ms: number };
type Probe = (url: string, target: { host: string; port: number }, timeoutMs: number, signal: AbortSignal) => Promise<number>;

/**
 * Races the candidates: the first whose probe resolves wins, and every other probe is aborted
 * at that moment. null when none resolves within `budgetMs`.
 */
export function raceExits(
  candidates: Array<{ key: string; url: string }>,
  opts: { target?: { host: string; port: number }; budgetMs?: number; probe?: Probe } = {},
): Promise<ExitRaceWin | null> {
  const target = opts.target ?? EXIT_RACE_TARGET, budgetMs = opts.budgetMs ?? EXIT_RACE_BUDGET_MS, probe = opts.probe ?? probeExit;
  if (!candidates.length) return Promise.resolve(null);
  const ac = new AbortController();
  return new Promise((resolve) => {
    let left = candidates.length, over = false;
    const finish = (w: ExitRaceWin | null) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      ac.abort();
      resolve(w);
    };
    const timer = setTimeout(() => finish(null), budgetMs);
    candidates.forEach((c, index) => {
      probe(c.url, target, budgetMs, ac.signal).then(
        (ms) => finish({ key: c.key, index, ms }),
        () => { if (--left === 0) finish(null); },
      );
    });
  });
}

/** Whether the org may spend the provider's connections at all: what every grant of its sandboxes
 *  asks (residentialGrants.ts residentialGrants), so no race runs for a create that is refused. */
async function raceAllowed(orgId: string): Promise<boolean> {
  try {
    if (await residentialBudgetRefusal()) return false;
    if (await creditGateBlockReason(orgId)) return false;
    return await residentialProxyPaidFor(orgId);
  } catch { return false; }
}

export type ExitRace = {
  /** The sandbox's race deadline (epoch ms): residentialExitRaceUntil on the create. */
  until: number;
  /** Records the outcome on the sandbox once the race is over. Never throws. */
  settle: (sandboxId: string) => Promise<void>;
  /** The race itself: the winner and its provider, or null. */
  result: Promise<(ExitRaceWin & { provider: string }) | null>;
};

/**
 * Starts a browser's exit race, or null when it does not apply: the org does not have it, the
 * browser has a profile or no managed proxy, or no provider would grant a new session.
 * `country` is the managed proxy's (null = any).
 */
export function startExitRace(
  orgId: string, browserId: string, managed: { country: string | null } | null, profileId: string | null | undefined,
  deps: {
    enabled?: (orgId: string) => boolean; allowed?: (orgId: string) => Promise<boolean>; candidates?: typeof exitRaceCandidates;
    race?: typeof raceExits; record?: typeof recordExitRace; now?: () => number;
  } = {},
): ExitRace | null {
  if (!managed || profileId || !(deps.enabled ?? browserExitRaceEnabled)(orgId)) return null;
  const country = managed.country ? managed.country.toLowerCase() : null;
  const keys = Array.from({ length: EXIT_RACE_CANDIDATES }, (_, i) => exitRaceSessionKey(browserId, i));
  const plan = (deps.candidates ?? exitRaceCandidates)(orgId, country, keys);
  if (!plan) return null;
  const t0 = (deps.now ?? Date.now)();
  const race = deps.race ?? raceExits;
  const result = (deps.allowed ?? raceAllowed)(orgId)
    .then((ok) => (ok ? race(plan.candidates) : null))
    .then((w) => (w ? { ...w, provider: plan.provider } : null), () => null);
  const record = deps.record ?? recordExitRace;
  return {
    until: t0 + EXIT_RACE_HOLD_MS,
    result,
    settle: async (sandboxId) => {
      const w = await result;
      const kept = await record(sandboxId, w ? { key: w.key, provider: w.provider } : null).catch(() => false);
      console.log(w
        ? `[exit-race] ${browserId} ${sandboxId}: exit ${w.index + 1} of ${keys.length} won in ${w.ms} ms (${plan.provider})${kept ? '' : '; not kept: the sandbox was granted its own session first'}`
        : `[exit-race] ${browserId} ${sandboxId}: no exit finished within ${EXIT_RACE_BUDGET_MS} ms; the browser keeps its own session`);
    },
  };
}
