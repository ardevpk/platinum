// Outbound requests to addresses a customer names (webhook targets, a
// connected bucket's endpoint) must only ever reach the public internet.
// Without that, any org user can point one at 169.254.169.254 (cloud IMDS,
// IAM credentials) or an internal service and read the answer back.
//
// Two halves:
//   isBlockedIp     the address ranges that are never a customer's server:
//                   loopback, private, link-local, CGNAT, ULA, multicast,
//                   reserved, and v6 forms that embed one of those v4s.
//   pinnedFetch     resolve, refuse if ANY answer is blocked, and dial the
//                   vetted address itself (Host header and TLS SNI keep the
//                   name), so DNS cannot answer differently between the check
//                   and the connection. Redirects are never followed: a 3xx
//                   to an internal address would bypass the check.

// Expand an IPv6 literal to its eight 16-bit hextets, or null if it isn't a
// parseable v6 address. Handles `::` compression and an embedded dotted-quad
// tail (::ffff:1.2.3.4). Used so the guard can see THROUGH v6 wrappers that
// smuggle an internal v4 (mapped / NAT64 / 6to4).
function v6Hextets(input: string): number[] | null {
  if (!input.includes(':')) return null;
  let s = input;
  const dq = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dq) {
    const p = [+dq[1], +dq[2], +dq[3], +dq[4]];
    if (p.some((n) => n > 255)) return null;
    s = s.slice(0, dq.index) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  let groups: string[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;   // '::' must stand in for at least one hextet
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  const out = groups.map((g) => (g === '' || !/^[0-9a-f]{1,4}$/.test(g) ? NaN : parseInt(g, 16)));
  if (out.length !== 8 || out.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return out;
}

// If a v6 address embeds an IPv4 (mapped ::ffff:/96, v4-compat ::/96, NAT64
// 64:ff9b::/96, 6to4 2002::/16) return the dotted-quad so the v4 ranges get
// re-checked — otherwise `64:ff9b::a9fe:a9fe` (= 169.254.169.254) slips past.
function embeddedV4(hx: number[]): string | null {
  const dot = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeroHead = hx[0] === 0 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0 && hx[4] === 0;
  if (zeroHead && (hx[5] === 0xffff || hx[5] === 0)) return dot(hx[6], hx[7]); // mapped / compat
  if (hx[0] === 0x64 && hx[1] === 0xff9b && hx[2] === 0 && hx[3] === 0 && hx[4] === 0 && hx[5] === 0)
    return dot(hx[6], hx[7]);                                                   // NAT64
  if (hx[0] === 0x2002) return dot(hx[1], hx[2]);                               // 6to4
  return null;
}

/** True for any address a customer-named endpoint must never reach. Unparseable is blocked. */
export function isBlockedIp(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = +m[1], b = +m[2], c = +m[3], d = +m[4];
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;  // malformed octet → fail closed
    return a === 0 || a === 127 || a === 10
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 192 && b === 0 && c === 0)                        // 192.0.0.0/24 IETF protocol assignments
      || (a === 198 && (b === 18 || b === 19))                    // 198.18.0.0/15 benchmarking
      || a >= 224;                                                // multicast, reserved, broadcast
  }
  let l = ip.toLowerCase();
  const pct = l.indexOf('%'); if (pct >= 0) l = l.slice(0, pct);   // drop zone id (fe80::1%eth0)
  const hx = v6Hextets(l);
  if (!hx) return true;                                            // not a v4 or v6 literal → fail closed
  const v4 = embeddedV4(hx);
  if (v4) return isBlockedIp(v4);
  if (hx.every((h) => h === 0)) return true;                       // ::            (unspecified)
  if (hx[0] === 0 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0
    && hx[4] === 0 && hx[5] === 0 && hx[6] === 0 && hx[7] === 1) return true; // ::1 (loopback)
  if ((hx[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10     link-local
  if ((hx[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7      unique-local
  if ((hx[0] & 0xff00) === 0xff00) return true;                    // ff00::/8      multicast
  return false;
}

/** The endpoint may not be dialed: it names, or resolves to, a blocked address. */
export class EgressRefused extends Error {
  constructor(public reason: 'blocked_address' | 'unresolvable' | 'bad_url', message: string) {
    super(message);
    this.name = 'EgressRefused';
  }
}

export type Lookup = (host: string) => Promise<string[]>;

const systemLookup: Lookup = async (host) => {
  const { lookup } = await import('node:dns/promises');
  const res = await lookup(host, { all: true }).catch(() => [] as { address: string }[]);
  return res.map((r) => r.address);
};

const isIpLiteral = (h: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');

/**
 * Every address `host` resolves to, when none of them is blocked. One blocked
 * answer refuses the lot: a name that resolves to both a public and an
 * internal address is a rebinding setup, not a server.
 */
export async function resolvePublic(host: string, lookup: Lookup = systemLookup): Promise<string[]> {
  const h = host.replace(/^\[|\]$/g, '');
  const addrs = isIpLiteral(h) ? [h] : await lookup(h);
  if (!addrs.length) throw new EgressRefused('unresolvable', `${h} does not resolve`);
  for (const a of addrs) {
    if (isBlockedIp(a)) throw new EgressRefused('blocked_address', `${h} resolves to an address that is not on the public internet`);
  }
  return addrs;
}

/** The connection never opened, so nothing was sent and another address may be tried. */
function neverConnected(e: any): boolean {
  const code = String(e?.code ?? '');
  return /^(ConnectionRefused|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ConnectionClosed)$/.test(code)
    || /Unable to connect|ConnectionRefused/i.test(String(e?.message ?? ''));
}

export type PinnedInit = Omit<RequestInit, 'redirect'> & { timeoutMs?: number };

/**
 * fetch(), dialed at a vetted address of the URL's host. HTTPS only. The
 * check runs on every call, so a name that turns internal later is refused
 * then. A 3xx comes back as it is: never followed.
 */
export async function pinnedFetch(url: string, init: PinnedInit = {}, lookup: Lookup = systemLookup): Promise<Response> {
  let u: URL;
  try { u = new URL(url); } catch { throw new EgressRefused('bad_url', 'not a URL'); }
  if (u.protocol !== 'https:') throw new EgressRefused('bad_url', 'only https endpoints are allowed');
  if (u.username || u.password) throw new EgressRefused('bad_url', 'an endpoint must not carry credentials in its URL');
  const addrs = await resolvePublic(u.hostname, lookup);
  const host = u.host;
  const serverName = u.hostname.replace(/^\[|\]$/g, '');
  const headers = new Headers(init.headers);
  headers.set('host', host);
  const replayable = !(init.body instanceof ReadableStream);
  const { timeoutMs, ...rest } = init;
  let last: unknown = null;
  for (const addr of addrs.slice(0, 4)) {
    const dial = new URL(u.toString());
    dial.hostname = addr.includes(':') ? `[${addr}]` : addr;
    try {
      return await fetch(dial.toString(), {
        ...rest, headers, redirect: 'manual',
        ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
        // Bun: verify the certificate against the name, not the address dialed.
        tls: { serverName },
        ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
      } as any);
    } catch (e) {
      last = e;
      if (!replayable || !neverConnected(e)) throw e;
    }
  }
  throw last;
}
