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
// (exec-largeOutput.test.ts).
//
// The reply is the guest's, and an org's guest can be anything, so it is held
// to what the guest agent writes (json.Marshal of a flat struct) before a byte
// of it is passed on: ExecReplyScanner reads each chunk as it arrives, once, in
// O(n) with no allocation per byte, and refuses (ExecReplyInvalid, a 502 that
// is never parsed) anything else:
//
//   - not one flat object: a nested object or array, trailing bytes, a cut-off;
//   - more than MAX_MEMBERS members (an exec reply has at most 8; 190 MiB of
//     `,"a":1` members blocked the event loop 13.8 s through a per-member parse);
//   - a string with a raw control byte or a malformed escape (a raw newline
//     made an unparseable 200);
//   - a key, a literal or the `error` string past its small bound.
//
// Only `ok` and `error` are read out (the answer's `error` member). Nothing
// larger than MAX_ERROR_BYTES is ever parsed.

import { parsePositiveInt } from '../bodyBudget';

/** Members a reply may have. The guest's exec reply has at most 8 (main.go resp). */
const MAX_MEMBERS = 32;
const MAX_KEY_BYTES = 64;
const MAX_LITERAL_BYTES = 32;
/** The `error` member is parsed (the answer repeats it); a real one is a line or two. */
const MAX_ERROR_BYTES = 64 * 1024;

/** The command ran, and its reply is not a well-formed exec reply; nothing of it is passed on. */
export class ExecReplyInvalid extends Error {
  readonly code = 'exec_reply_invalid';
  constructor(public readonly reason: string) {
    super(`the sandbox's reply is not a well-formed exec result (${reason})`);
    this.name = 'ExecReplyInvalid';
  }
}

export type ExecReplyHead = { ok: unknown; error: unknown };

const enum S {
  BeforeObject, FirstKeyOrEnd, BeforeKey, Key, AfterKey, BeforeValue, Str, Literal, AfterValue, Done,
}

const isWs = (b: number) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
const isHex = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
const LITERAL = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const KEY_OK = 'ok';
const KEY_ERROR = 'error';

/**
 * Validates one exec reply pushed in chunks, and reads its `ok` and `error`.
 * push() never throws; finish() returns the head or throws ExecReplyInvalid.
 */
export class ExecReplyScanner {
  private s = S.BeforeObject;
  private failed: string | null = null;
  private members = 0;
  /** Inside a string: an escape is open (1), or this many \u hex digits are still due (2..5 = 4..1 left). */
  private esc = 0;
  private inKey = false;
  private key: number[] = [];
  private keyName = '';
  private lit: number[] = [];
  private capture: Uint8Array[] | null = null;
  /** Bytes of the current string so far, its quotes not counted. */
  private strBytes = 0;
  private head: ExecReplyHead = { ok: undefined, error: undefined };

  private fail(why: string) { if (!this.failed) this.failed = why; }

  push(c: Uint8Array): void {
    const n = c.length;
    let i = 0;
    while (i < n && !this.failed) {
      const b = c[i];
      switch (this.s) {
        case S.BeforeObject:
          if (isWs(b)) { i++; break; }
          if (b !== 0x7b) { this.fail('not an object'); break; }
          this.s = S.FirstKeyOrEnd; i++; break;
        case S.FirstKeyOrEnd:
        case S.BeforeKey:
          if (isWs(b)) { i++; break; }
          if (b === 0x7d && this.s === S.FirstKeyOrEnd) { this.s = S.Done; i++; break; }
          if (b !== 0x22) { this.fail('a member name was expected'); break; }
          if (++this.members > MAX_MEMBERS) { this.fail(`more than ${MAX_MEMBERS} members`); break; }
          this.openString(true); i++; break;
        case S.AfterKey:
          if (isWs(b)) { i++; break; }
          if (b !== 0x3a) { this.fail('":" was expected'); break; }
          this.s = S.BeforeValue; i++; break;
        case S.BeforeValue:
          if (isWs(b)) { i++; break; }
          if (b === 0x22) { this.openString(false); i++; break; }
          if (b === 0x7b || b === 0x5b) { this.fail('a nested object or array'); break; }
          this.s = S.Literal; this.lit.length = 0; break;
        case S.Literal:
          if (isWs(b) || b === 0x2c || b === 0x7d) { this.endLiteral(); break; }
          if (this.lit.length >= MAX_LITERAL_BYTES) { this.fail('a literal is too long'); break; }
          this.lit.push(b); i++; break;
        case S.AfterValue:
          if (isWs(b)) { i++; break; }
          if (b === 0x2c) { this.s = S.BeforeKey; i++; break; }
          if (b === 0x7d) { this.s = S.Done; i++; break; }
          this.fail('"," or "}" was expected'); break;
        case S.Done:
          if (isWs(b)) { i++; break; }
          this.fail('bytes after the object'); break;
        case S.Key:
        case S.Str:
          i = this.string(c, i);
          break;
      }
    }
  }

  /** One run of a string (key or value) from `i`; returns where it stopped. */
  private string(c: Uint8Array, i: number): number {
    const n = c.length;
    const from = i;
    while (i < n) {
      if (this.esc === 1) {
        const b = c[i];
        if (b === 0x75) this.esc = 5;
        else if (b === 0x22 || b === 0x5c || b === 0x2f || b === 0x62 || b === 0x66 || b === 0x6e || b === 0x72 || b === 0x74) this.esc = 0;
        else { this.fail('a malformed escape'); return n; }
        i++; continue;
      }
      if (this.esc > 1) {
        if (!isHex(c[i])) { this.fail('a malformed \\u escape'); return n; }
        this.esc = this.esc === 2 ? 0 : this.esc - 1;
        i++; continue;
      }
      // The hot loop: everything but a quote, a backslash or a control byte.
      let d = 0;
      while (i < n) {
        d = c[i];
        if (d === 0x22 || d === 0x5c || d < 0x20) break;
        i++;
      }
      if (i >= n) break;
      if (d < 0x20) { this.fail('a raw control byte in a string'); return n; }
      if (d === 0x5c) { this.esc = 1; i++; continue; }
      this.keep(c, from, i);   // the closing quote is at i
      if (!this.failed) this.closeString();
      return i + 1;
    }
    this.keep(c, from, n);
    return n;
  }

  /** The current string's bytes from..to: counted, and kept for a member name or the `error` value. */
  private keep(c: Uint8Array, from: number, to: number) {
    if (to <= from) return;
    this.strBytes += to - from;
    if (this.inKey) {
      if (this.key.length + (to - from) > MAX_KEY_BYTES) { this.fail('a member name is too long'); return; }
      for (let k = from; k < to; k++) this.key.push(c[k]);
      return;
    }
    if (!this.capture) return;
    if (this.strBytes > MAX_ERROR_BYTES) { this.fail('the error member is too long'); return; }
    this.capture.push(c.slice(from, to));
  }

  private openString(inKey: boolean) {
    this.s = inKey ? S.Key : S.Str;
    this.inKey = inKey;
    this.strBytes = 0;
    this.key.length = 0;
    this.capture = !inKey && this.keyName === KEY_ERROR ? [] : null;
  }

  private closeString() {
    if (this.inKey) {
      this.keyName = String.fromCharCode(...this.key);
      this.s = S.AfterKey;
      return;
    }
    if (this.keyName === KEY_ERROR) {
      const all = new Uint8Array(this.strBytes + 2);
      all[0] = 0x22;
      let o = 1;
      for (const p of this.capture!) { all.set(p, o); o += p.length; }
      all[o] = 0x22;
      try { this.head.error = JSON.parse(new TextDecoder().decode(all)); } catch { this.fail('the error member is not a string'); }
    } else if (this.keyName === KEY_OK) {
      this.head.ok = this.strBytes > 0 ? 'x' : '';   // as truthy as the string is
    }
    this.capture = null;
    this.s = S.AfterValue;
  }

  private endLiteral() {
    const t = String.fromCharCode(...this.lit);
    if (!LITERAL.test(t)) { this.fail('a malformed literal'); return; }
    if (this.keyName === KEY_OK) this.head.ok = JSON.parse(t);
    else if (this.keyName === KEY_ERROR) this.head.error = JSON.parse(t);
    this.s = S.AfterValue;
  }

  /** The reply's `ok` and `error`, once every byte has been pushed. */
  finish(): ExecReplyHead {
    if (!this.failed && this.s === S.Literal) this.endLiteral();
    if (!this.failed && this.s !== S.Done) this.fail('cut off');
    if (this.failed) throw new ExecReplyInvalid(this.failed);
    return this.head;
  }
}

/** Scan a whole reply at once (tests, and a caller that has it in one buffer). */
export function scanExecReply(json: Uint8Array): ExecReplyHead {
  const s = new ExecReplyScanner();
  s.push(json);
  return s.finish();
}

/**
 * The three parts of /exec's answer around a scanned raw reply. `extra` is
 * spread after `error`, as the small path spreads clampEcho.
 */
export function execAnswerParts(head: ExecReplyHead, json: Uint8Array, extra: Record<string, unknown>): [Uint8Array, Uint8Array, Uint8Array] {
  // c.json({ result, error: result.ok ? undefined : result.error, ...extra }): undefined members are dropped.
  let tail = '';
  if (!head.ok && head.error !== undefined) tail += `,"error":${JSON.stringify(head.error)}`;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) tail += `,${JSON.stringify(k)}:${JSON.stringify(v)}`;
  const enc = new TextEncoder();
  return [enc.encode('{"result":'), json, enc.encode(`${tail}}`)];
}

/** The slowest a client may read a large reply. PT_EXEC_LARGE_REPLY_MIN_BPS, default 1 MiB/s. */
export const EXEC_REPLY_MIN_BYTES_PER_S = parsePositiveInt(process.env.PT_EXEC_LARGE_REPLY_MIN_BPS, 1024 * 1024);
/** ...measured over this window. PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, default 30 s. */
export const EXEC_REPLY_RATE_WINDOW_MS = parsePositiveInt(process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, 30_000);
const VIEW_BYTES = 1024 * 1024;

/**
 * Hands out a reply's parts as views of at most 1 MiB of their own buffers,
 * one at a time as the client takes them; never a copy. A client that takes
 * less than EXEC_REPLY_MIN_BYTES_PER_S over EXEC_REPLY_RATE_WINDOW_MS (or
 * nothing: gone, or a response built and never sent) gets `onSlow` once: the
 * caller cuts the response and releases the reply, which would otherwise hold
 * up to 192 MiB of the budget for as long as the connection stays open.
 */
export class PartsWriter {
  private idx = 0;
  private off = 0;
  private sent = 0;
  private marks: Array<[number, number]> = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private parts: Uint8Array[], onSlow: () => void) {
    this.marks.push([Date.now(), 0]);
    this.timer = setInterval(() => {
      const now = Date.now();
      this.marks.push([now, this.sent]);
      // marks[0] becomes the newest mark at least a window old.
      while (this.marks.length > 1 && now - this.marks[1][0] >= EXEC_REPLY_RATE_WINDOW_MS) this.marks.shift();
      const [t0, s0] = this.marks[0];
      if (now - t0 >= EXEC_REPLY_RATE_WINDOW_MS && (this.sent - s0) * 1000 < EXEC_REPLY_MIN_BYTES_PER_S * (now - t0)) {
        this.stop();
        onSlow();
      }
    }, Math.max(20, Math.floor(EXEC_REPLY_RATE_WINDOW_MS / 6)));
    this.timer.unref?.();
  }

  /** The next view, or null when everything has been handed out. */
  next(): Uint8Array | null {
    while (this.idx < this.parts.length && this.off >= this.parts[this.idx].length) { this.idx++; this.off = 0; }
    if (this.idx >= this.parts.length) return null;
    const part = this.parts[this.idx];
    const from = this.off;
    this.off = Math.min(part.length, from + VIEW_BYTES);
    this.sent += this.off - from;
    return part.subarray(from, this.off);
  }

  /** No more watching, and the parts are let go. Idempotent. */
  stop(): void {
    clearInterval(this.timer);
    this.parts = [];
  }
}

/**
 * The response body of a large reply on the synchronous path: `parts` as
 * views, one per pull. `settle` runs exactly once: false once the last byte is
 * taken, true when the client cancels or reads too slowly (the stream is then
 * errored, which ends the response).
 */
export function largeReplyBody(parts: Uint8Array[], settle: (failed: boolean) => void): ReadableStream<Uint8Array> {
  let settled = false;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const finish = (failed: boolean) => {
    if (settled) return;
    settled = true;
    writer.stop();
    try { settle(failed); } catch (e) { console.error('[exec] large reply settle threw:', (e as Error)?.stack ?? e); }
  };
  const writer = new PartsWriter(parts, () => {
    try { ctrl?.error(new Error('the client read the exec reply below the minimum rate')); } catch { /* already over */ }
    finish(true);
  });
  return new ReadableStream<Uint8Array>({
    start(c) { ctrl = c; },
    pull(c) {
      const v = writer.next();
      if (v) c.enqueue(v);
      else { c.close(); finish(false); }
    },
    cancel() { finish(true); },
  }, { highWaterMark: 0 });
}
