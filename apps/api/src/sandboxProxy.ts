// Sandbox-traffic gateway. Translates a public preview-URL request into a
// forwarded HTTP call to whichever sandbox host currently owns the sandbox.
// The point of running this on the CP is so that:
//
//  1. There's only ONE public hostname pattern for sandbox URLs
//     (`*.sbx.<your-domain>` → CP), regardless of how many sandbox hosts
//     you have, or which one currently owns a given sandbox.
//
//  2. A sandbox can move between hosts (migrate, restore-from-backup, etc.)
//     mid-session without changing its URL.
//
//  3. Sandbox hosts can keep `:80` firewalled to the CP IP only — they no
//     longer need to be on the public internet.
//
// Wire:
//   client → Caddy (:443, `*.sbx.<dom>`) → Bun CP → host.public_ip:80 → VM
//                                                   ^ private edge-proxy
//
// We forward to the same edge-proxy that single-box deploys already use, so
// HMAC token check (?t=…), public/private gating, exposed-port table, and
// WebSocket upgrade-handling all stay where they are. The CP just adds the
// host-routing layer in front.
//
// Implementation note: we use raw `Bun.connect` rather than `fetch` /
// `node:http`. The Bun-implemented HTTP clients exhibit a "Unable to
// connect" 502 short-circuit when called from inside a Bun.serve handler
// against an arbitrary IP — verified against a destination that the same
// code in a fresh `bun run` reaches just fine, and that `Bun.connect`
// from inside the same handler also reaches. Until that's fixed upstream,
// we open the TCP socket ourselves and speak HTTP/1.1 directly.

import { sql } from './db/client';
import { connect as bunConnect, type Socket } from 'bun';

// Hostname suffix the gateway responds to. Set DNAH_SBX_DOMAIN=sbx.your.dom.
// Anything not ending with this suffix falls through to the normal API.
const SBX_DOMAIN = (process.env.DNAH_SBX_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');

// Where each sandbox host's edge-proxy lives. The default `:80` matches the
// systemd unit. Override only if you remap.
const EDGE_PORT = parseInt(process.env.DNAH_EDGE_PORT ?? '80');

export function sandboxDomainConfigured(): string { return SBX_DOMAIN; }

// Match `Host: <port>-<shortid>.<SBX_DOMAIN>`. Returns parsed parts or null.
// `shortid` is the lowercase tail of `sbx_<ulid>` — the same shape the
// existing edge-proxy uses.
export function matchSandboxHost(hostHeader: string): { port: number; shortId: string } | null {
  if (!SBX_DOMAIN) return null;
  const host = hostHeader.toLowerCase().split(':')[0]; // strip :port if any
  if (!host.endsWith('.' + SBX_DOMAIN)) return null;
  const first = host.split('.')[0] ?? '';
  const m = first.match(/^(\d+)-([a-z0-9]+)$/);
  if (!m) return null;
  const port = parseInt(m[1]);
  if (port < 1 || port > 65535) return null;
  return { port, shortId: m[2] };
}

// Cache the (shortId → host public IP) mapping briefly so a burst of
// requests doesn't hammer Postgres. 1 s TTL is plenty — host moves are rare
// and a slightly stale answer just means one extra round-trip on the next
// req when the cache flushes.
type RouteRow = {
  sbxId: string; publicIp: string | null; state: string | null;
  internalIp: string | null; orgId: string;
  exposedPorts: number[]; exposures: Record<string, { public: boolean; has_token: boolean }>;
  deleted: boolean;
};
const routeCache = new Map<string, { row: RouteRow | null; until: number }>();
const ROUTE_CACHE_TTL_MS = 1000;

async function lookupRoute(shortId: string): Promise<RouteRow | null> {
  const now = Date.now();
  const c = routeCache.get(shortId);
  if (c && c.until > now) return c.row;

  // Raw SQL — one query, joins a nullable FK, drizzle inference would just
  // add noise. Pull everything the host edge needs so we can hint-forward
  // and skip the host-side Postgres roundtrip.
  const full = 'sbx_' + shortId;
  const rows = await sql`
    SELECT s.id AS sbx_id, h.public_ip AS public_ip, s.state AS state,
           s.internal_ip AS internal_ip, s.org_id AS org_id,
           s.exposed_ports AS exposed_ports, s.metadata AS metadata,
           s.deleted_at AS deleted_at
      FROM sandboxes s
      LEFT JOIN hosts h ON h.id = s.host_id
     WHERE lower(s.id) = lower(${full})
     LIMIT 1
  `;
  const r = rows[0] as any;
  const row: RouteRow | null = r ? {
    sbxId: r.sbx_id,
    publicIp: r.public_ip,
    state: r.state,
    internalIp: r.internal_ip,
    orgId: r.org_id,
    exposedPorts: r.exposed_ports ?? [],
    exposures: r.metadata?.exposures ?? {},
    deleted: !!r.deleted_at,
  } : null;
  routeCache.set(shortId, { row, until: now + ROUTE_CACHE_TTL_MS });
  return row;
}

// Sign the hint payload so the host edge can trust it without round-tripping
// to Postgres. Shared secret is EDGE_HINT_SECRET (same on CP + every host).
const HINT_SECRET = process.env.EDGE_HINT_SECRET ?? '';
let hintKeyPromise: Promise<CryptoKey> | null = null;
function hintKey(): Promise<CryptoKey> {
  if (!hintKeyPromise) {
    hintKeyPromise = crypto.subtle.importKey(
      'raw', new TextEncoder().encode(HINT_SECRET), { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign'],
    );
  }
  return hintKeyPromise;
}
const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function buildRouteHint(row: RouteRow): Promise<{ payload: string; sig: string } | null> {
  if (!HINT_SECRET) return null;
  const j = {
    id: row.sbxId, internalIp: row.internalIp, ports: row.exposedPorts,
    orgId: row.orgId, state: row.state, deleted: row.deleted, exposures: row.exposures,
  };
  const payload = btoa(JSON.stringify(j));
  const k = await hintKey();
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(payload)));
  return { payload, sig: toB64u(sig) };
}

function notFound(reason: string, status = 404): Response {
  return new Response(`<!doctype html><meta charset=utf-8><title>${status}</title>
<body style="font-family:ui-monospace,monospace;background:#0a0a0a;color:#999;padding:40px">
  <h1 style="color:#fff">${status}</h1>
  <p>This sandbox URL is not active.</p>
  <p style="color:#666;font-size:12px">${reason}</p>
</body>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

// Headers we strip before forwarding to the sandbox host's edge-proxy.
// `host` we set explicitly (preserving the original so the edge-proxy can
// parse `<port>-<shortid>.*`); `content-length` is recomputed by Bun's
// fetch when we set body; hop-by-hop headers are dropped per RFC 7230.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export async function proxySandboxRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const incomingHost = req.headers.get('host') ?? '';
  const parsed = matchSandboxHost(incomingHost);
  if (!parsed) return notFound('host-format');

  const route = await lookupRoute(parsed.shortId);
  if (!route)             return notFound('no-such-sandbox');
  if (!route.publicIp)    return notFound('sandbox-not-placed-on-a-host-yet', 503);
  // State filtering (deleted, archived, etc.) is the edge-proxy's job — it
  // also handles auto-resume on inbound HTTP. We just route.

  // Build forwarded headers. Preserve original Host so the downstream
  // edge-proxy's regex (`<port>-<shortid>.<anything>`) keeps matching.
  const fwdHeaders = new Headers();
  for (const [k, v] of req.headers) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'host') continue;
    fwdHeaders.set(k, v);
  }
  fwdHeaders.set('host', incomingHost);
  fwdHeaders.set('x-forwarded-for', req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for') ?? '');
  fwdHeaders.set('x-forwarded-host', incomingHost);
  fwdHeaders.set('x-forwarded-proto', url.protocol.replace(':', ''));

  // Pre-resolved route hint so the host edge can skip its own Postgres lookup
  // (the CP's Postgres is bound to localhost, not reachable from sandbox hosts).
  const hint = await buildRouteHint(route);
  if (hint) {
    fwdHeaders.set('x-dnah-route', hint.payload);
    fwdHeaders.set('x-dnah-route-sig', hint.sig);
  }

  // Build the HTTP/1.1 request line + header block. We force `Connection:
  // close` so the upstream signals end-of-body by closing the socket — that
  // way we don't need a content-length/chunked decoder, we just stream until
  // close.
  fwdHeaders.set('connection', 'close');
  const reqBodyBytes: Uint8Array | null =
    ['GET', 'HEAD'].includes(req.method) || !req.body
      ? null
      : new Uint8Array(await req.arrayBuffer());
  if (reqBodyBytes) fwdHeaders.set('content-length', String(reqBodyBytes.length));

  let reqText = `${req.method} ${url.pathname}${url.search} HTTP/1.1\r\n`;
  for (const [k, v] of fwdHeaders) reqText += `${k}: ${v}\r\n`;
  reqText += '\r\n';
  const reqBytes = new TextEncoder().encode(reqText);

  return new Promise<Response>((resolve) => {
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let headerBuf = new Uint8Array(0);
    let headersDone = false;
    let resolved = false;
    // Body framing — set after we parse the headers. Three paths:
    //   chunked:        Transfer-Encoding: chunked
    //   content-length: identity body of known length (close after N bytes)
    //   close-delimited: identity body, end-of-body = socket close
    // We set `Connection: close` on the upstream request but Bun.serve doesn't
    // always honor that on the response side, so we MUST handle content-length
    // explicitly — otherwise the response stream stays open forever and Caddy
    // never sends the trailing chunked-0 to the client (verified bug: HMAC 404s
    // hung curl for 10s before close-of-write).
    let chunked = false;
    let identityRemaining = -1;      // -1 = unknown / close-delimited
    // For chunked: accumulating buffer + state-machine state.
    let chunkBuf = new Uint8Array(0);
    let chunkRemaining = 0;          // bytes left in current chunk
    let chunkExpectSize = true;      // next thing to parse is a chunk-size line

    const feedBody = (data: Uint8Array) => {
      if (!chunked) {
        if (identityRemaining === 0) return;  // already done
        if (identityRemaining > 0) {
          const take = Math.min(identityRemaining, data.length);
          bodyController?.enqueue(take === data.length ? data : data.subarray(0, take));
          identityRemaining -= take;
          if (identityRemaining === 0) {
            try { bodyController?.close(); } catch {}
            try { sock.end(); } catch {}
          }
          return;
        }
        bodyController?.enqueue(data);
        return;
      }
      // Append + drain the chunk parser.
      const merged = new Uint8Array(chunkBuf.length + data.length);
      merged.set(chunkBuf, 0); merged.set(data, chunkBuf.length);
      chunkBuf = merged;
      while (chunkBuf.length > 0) {
        if (chunkExpectSize) {
          const nl = indexOfCRLF(chunkBuf);
          if (nl < 0) return;          // need more bytes
          const line = new TextDecoder('latin1').decode(chunkBuf.subarray(0, nl));
          // Drop chunk-extensions after `;`.
          const sizeHex = line.split(';')[0].trim();
          chunkRemaining = parseInt(sizeHex, 16);
          chunkBuf = chunkBuf.subarray(nl + 2);
          chunkExpectSize = false;
          if (chunkRemaining === 0) {
            // Last chunk — followed by trailers + CRLF CRLF. We don't forward
            // trailers; just close the body once we see the final CRLF.
            try { bodyController?.close(); } catch {}
            try { sock.end(); } catch {}
            return;
          }
        } else {
          // Reading chunkRemaining bytes of payload, then the trailing CRLF.
          if (chunkRemaining > 0) {
            const take = Math.min(chunkRemaining, chunkBuf.length);
            bodyController?.enqueue(chunkBuf.subarray(0, take));
            chunkBuf = chunkBuf.subarray(take);
            chunkRemaining -= take;
            if (chunkRemaining > 0) return;  // need more bytes
          }
          // Consume the CRLF after the chunk data.
          if (chunkBuf.length < 2) return;   // need more bytes
          chunkBuf = chunkBuf.subarray(2);
          chunkExpectSize = true;
        }
      }
    };

    const finishHeaders = (raw: Uint8Array) => {
      // Parse status line + headers from `raw` (everything before the CRLF CRLF
      // delimiter). Anything after goes into the body machine.
      const headerEnd = indexOfCRLFCRLF(raw);
      if (headerEnd < 0) return false;
      const headBytes = raw.subarray(0, headerEnd);
      const rest = raw.subarray(headerEnd + 4);

      const headText = new TextDecoder('latin1').decode(headBytes);
      const lines = headText.split('\r\n');
      const status = parseInt((lines[0].split(' ')[1] ?? '502').trim()) || 502;
      const respHeaders = new Headers();
      let upstreamChunked = false;
      let upstreamContentLength = -1;
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx < 0) continue;
        const k = lines[i].slice(0, idx).trim().toLowerCase();
        const v = lines[i].slice(idx + 1).trim();
        if (k === 'transfer-encoding' && v.toLowerCase().includes('chunked')) {
          upstreamChunked = true;
          continue;                    // strip — we decode and re-frame
        }
        if (k === 'content-length') {
          const n = parseInt(v);
          if (Number.isFinite(n) && n >= 0) upstreamContentLength = n;
        }
        if (HOP_BY_HOP.has(k)) continue;
        respHeaders.append(k, v);
      }
      chunked = upstreamChunked;
      if (!chunked && upstreamContentLength >= 0) identityRemaining = upstreamContentLength;

      const body = new ReadableStream<Uint8Array>({
        start(c) { bodyController = c; },
        cancel() { try { sock.end(); } catch {} },
      });
      headersDone = true;
      resolved = true;
      resolve(new Response(body, { status, headers: respHeaders }));
      // CL=0 → close immediately; nothing in `rest` for the body.
      if (!chunked && identityRemaining === 0) {
        try { bodyController?.close(); } catch {}
        try { sock.end(); } catch {}
      } else if (rest.length) {
        feedBody(rest);
      }
      return true;
    };

    const sock: Socket = bunConnect({
      hostname: route.publicIp!,
      port: EDGE_PORT,
      socket: {
        open(s) {
          s.write(reqBytes);
          if (reqBodyBytes) s.write(reqBodyBytes);
        },
        data(_s, chunk) {
          if (headersDone) {
            feedBody(new Uint8Array(chunk));
            return;
          }
          const merged = new Uint8Array(headerBuf.length + chunk.length);
          merged.set(headerBuf, 0); merged.set(chunk, headerBuf.length);
          headerBuf = merged;
          if (headerBuf.length > 64 * 1024) {
            if (!resolved) { resolved = true; resolve(notFound('upstream-headers-too-large', 502)); }
            try { sock.end(); } catch {}
            return;
          }
          finishHeaders(headerBuf);
        },
        close() {
          if (bodyController) try { bodyController.close(); } catch {}
          else if (!resolved) { resolved = true; resolve(notFound('upstream-closed-before-headers', 502)); }
        },
        error(_s, e) {
          console.error(`[sbx-proxy] upstream error ${route.publicIp}:${EDGE_PORT} ${e?.message ?? e}`);
          if (bodyController) try { bodyController.error(e); } catch {}
          else if (!resolved) { resolved = true; resolve(notFound(`upstream-error: ${e?.message ?? e}`, 502)); }
        },
      },
    }) as unknown as Socket;
  });
}

// Find index of '\r\n\r\n' in a Uint8Array, or -1 if not present.
function indexOfCRLFCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) return i;
  }
  return -1;
}
// Find index of '\r\n' in a Uint8Array, or -1 if not present.
function indexOfCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 1 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}
