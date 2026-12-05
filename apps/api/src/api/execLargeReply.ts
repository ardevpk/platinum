// /exec's answer for a reply over 16 MiB (an org with execOutputMaxMiB,
// invmAgent.ts execInvmLargeReply). The small path parses the guest's JSON and
// re-serializes it with c.json; for a 171 MiB reply that peaked at 707 MiB of
// RSS (the frame, its decoded text, the parsed strings, the stringified answer,
// its bytes). Here the guest's JSON is spliced into the answer as it is:
//
//   {"result":<the guest's reply, byte for byte>,"error":...,"timeout_ms":...}
//
// which is the same JSON value c.json({ result, error, ...clamp }) writes (key
// order included); only string escapes may be spelled differently. The bytes
// go out as 1 MiB views of a pull-based stream (responseStream.ts
// releaseOnSettle, views), so the process holds the frame and little else: the
// same 171 MiB reply through the real /exec path peaked at +215 MiB of RSS
// (exec-largeOutput.test.ts). Only `ok` and `error` are read out of it, by a
// scan of its top level that skips string bodies with indexOf, never decoding.

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
/** A key or a value read out of the reply is at most this long; past it the scan gives up (the caller parses whole). */
const MAX_SCANNED_TOKEN_BYTES = 64 * 1024;

const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
function skipWs(b: Uint8Array, i: number): number {
  while (i < b.length && isWs(b[i])) i++;
  return i;
}

/** The index just past the string that opens at `i` (a quote), or -1. Escaped quotes are skipped. */
function stringEnd(b: Uint8Array, i: number): number {
  for (let from = i + 1; ;) {
    const q = b.indexOf(QUOTE, from);
    if (q < 0) return -1;
    let slashes = 0;
    for (let k = q - 1; k > i && b[k] === BACKSLASH; k--) slashes++;
    if (slashes % 2 === 0) return q + 1;
    from = q + 1;
  }
}

const decoder = new TextDecoder();
function parseSmall(b: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  if (b.length > MAX_SCANNED_TOKEN_BYTES) return { ok: false };
  try { return { ok: true, value: JSON.parse(decoder.decode(b)) }; } catch { return { ok: false }; }
}

/**
 * The `ok` and `error` members of an exec reply (a flat JSON object), read
 * without decoding its string values. null when the bytes are not that shape
 * (a nested value, a malformed token, trailing bytes): the caller then parses
 * the reply whole. String bodies are not validated: a reply that hides a raw
 * control character in one reaches only the org whose own guest wrote it.
 */
export function scanExecReplyHead(b: Uint8Array): { ok: unknown; error: unknown } | null {
  let ok: unknown;
  let error: unknown;
  let i = skipWs(b, 0);
  if (b[i] !== 0x7b) return null;
  i = skipWs(b, i + 1);
  if (b[i] === 0x7d) i++;
  else for (;;) {
    if (b[i] !== QUOTE) return null;
    const keyEnd = stringEnd(b, i);
    if (keyEnd < 0) return null;
    const key = parseSmall(b.subarray(i, keyEnd));
    if (!key.ok || typeof key.value !== 'string') return null;
    i = skipWs(b, keyEnd);
    if (b[i] !== 0x3a) return null;
    i = skipWs(b, i + 1);
    const start = i;
    let end: number;
    if (b[i] === QUOTE) {
      end = stringEnd(b, i);
      if (end < 0) return null;
    } else if (b[i] === 0x7b || b[i] === 0x5b) {
      return null; // not an exec reply's shape
    } else {
      end = i;
      while (end < b.length && !isWs(b[end]) && b[end] !== 0x2c && b[end] !== 0x7d) end++;
      if (end === start || !parseSmall(b.subarray(start, end)).ok) return null;
    }
    if (key.value === 'ok' || key.value === 'error') {
      const v = parseSmall(b.subarray(start, end));
      if (!v.ok) return null;
      if (key.value === 'ok') ok = v.value; else error = v.value;
    }
    i = skipWs(b, end);
    if (b[i] === 0x2c) { i = skipWs(b, i + 1); continue; }
    if (b[i] === 0x7d) { i++; break; }
    return null;
  }
  return skipWs(b, i) === b.length ? { ok, error } : null;
}

/**
 * The three parts of /exec's answer around a raw reply, or null when the reply
 * cannot be scanned (parse it whole instead). `extra` is spread after `error`,
 * as the small path spreads clampEcho.
 */
export function execAnswerParts(json: Uint8Array, extra: Record<string, unknown>): [Uint8Array, Uint8Array, Uint8Array] | null {
  const head = scanExecReplyHead(json);
  if (!head) return null;
  // c.json({ result, error: result.ok ? undefined : result.error, ...extra }): undefined members are dropped.
  let tail = '';
  if (!head.ok && head.error !== undefined) tail += `,"error":${JSON.stringify(head.error)}`;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) tail += `,${JSON.stringify(k)}:${JSON.stringify(v)}`;
  const enc = new TextEncoder();
  return [enc.encode('{"result":'), json, enc.encode(`${tail}}`)];
}

/** A stream of `parts` in order, one per pull, never copied here. */
export function partsStream(parts: Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < parts.length) controller.enqueue(parts[next++]);
      else controller.close();
    },
    cancel() { next = parts.length; parts.length = 0; },
  }, { highWaterMark: 0 });
}
