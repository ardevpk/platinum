// HMAC token mint + verify for shareable public links.
// Token format: base64url(payload).base64url(hmac)
// Payload (compact JSON): {s: sandboxId, p: port, x: expiresAtUnix}

const DEFAULT_SECRET = 'dev-hmac-secret-change-in-production-please';
const SECRET = process.env.EDGE_HMAC_SECRET ?? DEFAULT_SECRET;
if (process.env.DNAH_PRODUCTION === '1' && SECRET === DEFAULT_SECRET) {
  throw new Error('refusing to start: EDGE_HMAC_SECRET is the dev default but DNAH_PRODUCTION=1 — generate a real secret (openssl rand -hex 32)');
}

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s: string): Uint8Array {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
async function hmac(payloadBytes: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const sig = await crypto.subtle.sign('HMAC', key, payloadBytes);
  return new Uint8Array(sig);
}

// Mint includes a per-(sandbox,port) generation `g` that the CP bumps every
// time the user revokes the port. Verifiers compare against the current
// generation; an old token whose port was revoked + re-exposed has a stale g
// and 401s. Without this, a leaked URL stayed valid forever once the port
// was re-exposed at any future point.
export async function mintHmacToken(sandboxId: string, port: number, ttlSeconds: number, generation: number = 0): Promise<string> {
  const payload = { s: sandboxId, p: port, g: generation, x: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await hmac(payloadBytes);
  return `${b64url(payloadBytes)}.${b64url(sig)}`;
}

export async function verifyHmacToken(
  token: string, expectSandboxId: string, expectPort: number,
  expectGeneration: number = 0,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'bad-format' };
  const payloadBytes = fromB64url(parts[0]);
  const sigBytes = fromB64url(parts[1]);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('HMAC', key, sigBytes, payloadBytes);
  if (!ok) return { ok: false, reason: 'bad-sig' };
  let payload: { s: string; p: number; x: number; g?: number };
  try { payload = JSON.parse(new TextDecoder().decode(payloadBytes)); }
  catch { return { ok: false, reason: 'bad-payload' }; }
  if (payload.s !== expectSandboxId) return { ok: false, reason: 'sandbox-mismatch' };
  if (payload.p !== expectPort) return { ok: false, reason: 'port-mismatch' };
  if (payload.x < Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired' };
  // Treat absent generation in old tokens as 0; new revokes bump to >0.
  if ((payload.g ?? 0) !== expectGeneration) return { ok: false, reason: 'revoked' };
  return { ok: true };
}
