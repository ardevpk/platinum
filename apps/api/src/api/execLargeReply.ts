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
