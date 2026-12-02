// Which residential proxy providers are healthy, as seen from this control-plane
// node. chooseResidentialProvider (residentialProxy.ts) skips an unhealthy one.
//
// ── The signal ──────────────────────────────────────────────────────────────
// The host tells the control plane nothing when a CONNECT fails. It fails that
// one connection closed and keeps its grant (upstream.go connectVia,
// upstreamStatusError; the 503/504 retry stays inside the host). What reaches
// the control plane is bytes (egressMetering.ts, a counter that also grows on a
// refused CONNECT) and grant requests (every upstreamCredTTL, whatever the
// provider answered). Neither says "the provider refused". So this node asks
// the providers itself: one CONNECT through each, the same request the host
// sends, to PROBE_TARGET. It reads the status line and closes; nothing goes
// through the tunnel, so a probe is a few hundred bytes.
//
// ── The rule ────────────────────────────────────────────────────────────────
// Anything but 200 is a failure: a 407 (a revoked credential, or an IPRoyal
// sub-user with no traffic left), a 5xx or a Massive 47x (no exit), a dial that
// is refused or times out. One failure is retried at once; a second failure
// marks the provider unhealthy for COOLDOWN_MS. Each later failure restarts the
// cooldown, so a provider comes back COOLDOWN_MS after its last failed probe
// and never sooner: a success during the cooldown does not end it.
//
// Probes run only while two or more providers are configured. With one there
// is nothing to fail over to, and health never refuses a grant.
//
// The state is in memory, per node. Two nodes can disagree for up to one probe
// interval; the provider recorded on the sandbox (residentialGrants.ts) keeps a
// sandbox from bouncing between them, since a node only moves a sandbox off a
// provider that node sees as unhealthy.

import net from 'node:net';
import { captureMessage } from './observability';
import { configuredResidentialProviders, residentialProviderUrl } from './residentialProxy';

export const PROBE_INTERVAL_MS = 60_000;
export const COOLDOWN_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
/** A CONNECT target any residential exit can reach. Nothing is sent to it. */
const PROBE_TARGET = 'www.cloudflare.com:443';
/** A fixed session key for the probe: the same exit each time, no new session per probe. */
const PROBE_KEY = '70742d70726f6265'; // "pt-probe" in hex

export class ResidentialHealth {
  private readonly until = new Map<string, number>();
  constructor(private readonly cooldownMs = COOLDOWN_MS, private readonly now: () => number = Date.now) {}

  /** Not inside a cooldown. A provider never probed is healthy. */
  readonly healthy = (name: string): boolean => (this.until.get(name) ?? 0) <= this.now();

  /** Starts (or restarts) the provider's cooldown. */
  markFailed(name: string): void {
    this.until.set(name, this.now() + this.cooldownMs);
  }

  /** The providers in a cooldown now, each with the epoch ms it ends. */
  skipped(): Record<string, number> {
    const now = this.now();
    return Object.fromEntries([...this.until].filter(([, t]) => t > now));
  }
}

/** This node's view, read by every grant (residentialGrants.ts). */
export const residentialHealth = new ResidentialHealth();

export type ProbeResult = { ok: true } | { ok: false; reason: string };

/**
 * One CONNECT through the proxy at `proxyUrl`. The reason it gives is a status
 * code, an errno code or a fixed phrase: never the URL, never its credential.
 */
export function probeResidentialProxy(proxyUrl: string, target = PROBE_TARGET, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  let host: string, port: number, auth: string;
  try {
    const u = new URL(proxyUrl);
    host = u.hostname;
    port = Number(u.port);
    auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    if (u.protocol !== 'http:' || !host || !port) throw new Error('unusable');
  } catch {
    // new URL()'s own message quotes its input, which is the credential.
    return Promise.resolve({ ok: false, reason: 'unusable proxy URL' });
  }
  return new Promise((resolve) => {
    let done = false;
    let head = '';
    // tcp4, like the host's dial (upstream.go connectVia).
    const sock = net.connect({ host, port, family: 4 });
    const finish = (r: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: `no answer within ${timeoutMs} ms` }), timeoutMs);
    sock.on('connect', () => {
      sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    sock.on('data', (d: Buffer) => {
      head += d.toString('latin1');
      const eol = head.indexOf('\r\n');
      if (eol < 0) {
        if (head.length > 4096) finish({ ok: false, reason: 'malformed answer' });
        return;
      }
      const status = /^HTTP\/1\.[01] (\d{3})\b/.exec(head.slice(0, eol))?.[1];
      if (!status) return finish({ ok: false, reason: 'malformed answer' });
      finish(status === '200' ? { ok: true } : { ok: false, reason: `CONNECT answered ${status}` });
    });
    sock.on('error', (e: NodeJS.ErrnoException) => finish({ ok: false, reason: `dial failed (${e.code ?? 'error'})` }));
    sock.on('close', () => finish({ ok: false, reason: 'closed before answering' }));
  });
}

export interface ProbeDeps {
  health: ResidentialHealth;
  probe: (proxyUrl: string) => Promise<ProbeResult>;
  log: (line: string) => void;
  page: (line: string, name: string) => void;
}

const defaultDeps: ProbeDeps = {
  health: residentialHealth,
  probe: (u) => probeResidentialProxy(u),
  log: (line) => console.warn(line),
  page: (line, name) => captureMessage(line, 'warning', { alertKey: `residential.provider_unhealthy.${name}` }),
};

/** One pass over every configured provider. Returns what each probe found. */
export async function probeResidentialProviders(deps: ProbeDeps = defaultDeps): Promise<Record<string, ProbeResult>> {
  const names = configuredResidentialProviders();
  if (names.length < 2) return {};
  const out: Record<string, ProbeResult> = {};
  await Promise.all(names.map(async (name) => {
    let url: string;
    try { url = residentialProviderUrl(name, { key: PROBE_KEY, country: null }); } catch { return; }
    let r = await deps.probe(url);
    if (!r.ok) r = await deps.probe(url);
    out[name] = r;
    if (r.ok) return;
    const wasHealthy = deps.health.healthy(name);
    deps.health.markFailed(name);
    const line = `[residential-health] ${name}: ${r.reason}, twice in a row; grants skip it for ${COOLDOWN_MS / 60_000} min`;
    deps.log(line);
    if (wasHealthy) deps.page(line, name);
  }));
  return out;
}

let started = false;

/** Every node: each one serves grants from its own view. */
export function startResidentialHealthProbe(): void {
  if (started) return;
  started = true;
  const timer = setInterval(() => {
    probeResidentialProviders().catch((e) => console.warn(`[residential-health] pass failed: ${(e as Error)?.name ?? 'error'}`));
  }, PROBE_INTERVAL_MS);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as { unref: () => void }).unref();
}
