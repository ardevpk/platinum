// /exec's spliced answer for a reply over 16 MiB (execLargeReply.ts) must be
// the JSON value c.json({ result, error: result.ok ? undefined : result.error,
// ...clamp }) writes, keys in the same order, for every reply the guest agent
// writes; and anything else must be refused before a byte of it is passed on,
// in time linear in its size (ExecReplyScanner).
import { expect, test } from 'bun:test';

// The read-rate window, shortened for the slow-reader case (read at import).
process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS = '300';
const { execAnswerParts, ExecReplyInvalid, ExecReplyScanner, largeReplyBody, scanExecReply } = await import('./execLargeReply');

const enc = (s: string) => new TextEncoder().encode(s);
const spliced = (parts: Uint8Array[]) => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return new TextDecoder().decode(all);
};
const viaCJson = (reply: string, extra: Record<string, unknown>) => {
  const result = JSON.parse(reply);
  return JSON.stringify({ result, error: result.ok ? undefined : result.error, ...extra });
};

const replies = [
  '{"ok":true,"stdout":"aGVsbG8=\\n","exit_code":0}',
  '{"ok":true,"exit_code":0}',
  '{"ok":false,"stdout":"x","stderr":"boom\\n","exit_code":2}',
  '{"ok":false,"exit_code":-1,"error":"timeout","timed_out":true}',
  '{"ok":false,"stdout":"say \\"ok\\":true and \\\\","error":"a \\"quoted\\" \\u2028 error \\u00e9","exit_code":1}',
  '{"stdout":"\\\\\\\\\\"","ok":false,"exit_code":127,"error":"exec: \\"nope\\": executable file not found in $PATH"}',
  ' { "ok" : true , "stdout" : "spaced" , "exit_code" : 0 } ',
  '{"exit_code":0,"stdout":"no ok key at all"}',
  '{"ok":false,"error":"","exit_code":1}',
  '{"ok":false,"error":null,"exit_code":1.5e2}',
  '{"stdout":"é中😀 \\b\\f\\n\\r\\t\\/","ok":true}',
  '{}',
];

/** The same scan, the reply pushed in pieces split at `cut`. */
function scanInPieces(b: Uint8Array, cut: number) {
  const s = new ExecReplyScanner();
  for (let i = 0; i < b.length; i += cut) s.push(b.subarray(i, i + cut));
  return s.finish();
}

test('the spliced answer is the value c.json writes, keys in order, wherever the chunks are cut', () => {
  for (const reply of replies) {
    const b = enc(reply);
    const head = scanExecReply(b);
    for (const cut of [1, 2, 3, 7]) expect([reply, cut, scanInPieces(b, cut)]).toEqual([reply, cut, head]);
    for (const extra of [{}, { timeout_ms: 1234, timeout_ms_clamped: true }]) {
      const got = spliced(execAnswerParts(head, b, extra));
      const want = viaCJson(reply, extra);
      expect([reply, JSON.parse(got)]).toEqual([reply, JSON.parse(want)]);
      expect([reply, Object.keys(JSON.parse(got))]).toEqual([reply, Object.keys(JSON.parse(want))]);
      expect(got.includes(reply)).toBe(true);
    }
  }
});

test('ok and error are read out of the top level only', () => {
  expect(scanExecReply(enc('{"ok":false,"stdout":"\\"ok\\":true,\\"error\\":\\"no\\"","error":"real"}'))).toEqual({ ok: false, error: 'real' });
});

test('anything but a flat, well-formed reply is refused, never parsed', () => {
  const bad: Array<[string, string]> = [
    ['', 'cut off'], ['[]', 'not an object'], ['{"ok":true', 'cut off'], ['{"ok":true}}', 'bytes after'],
    ['{"ok":true} x', 'bytes after'], ['{"a":{"b":1}}', 'nested'], ['{"a":[1]}', 'nested'], ['{"ok":tru}', 'literal'],
    ['{"s":"unterminated}', 'cut off'], ['{ok:true}', 'member name'], ['{"ok":true,}', 'member name'],
    ['{"s":"a\nb"}', 'control byte'], ['{"s":"a\tb"}', 'control byte'], ['{"s":"\\x"}', 'escape'], ['{"s":"\\u12G4"}', 'escape'],
    [`{"${'k'.repeat(65)}":1}`, 'member name is too long'], ['{"n":1234567890123456789012345678901234567890}', 'literal is too long'],
    [`{"error":"${'e'.repeat(64 * 1024 + 1)}"}`, 'error member is too long'],
    [`{${Array.from({ length: 33 }, (_, i) => `"k${i}":1`).join(',')}}`, 'more than 32 members'],
  ];
  for (const [reply, why] of bad) {
    let caught: unknown;
    try { scanExecReply(enc(reply)); } catch (e) { caught = e; }
    expect([reply.slice(0, 40), caught instanceof ExecReplyInvalid]).toEqual([reply.slice(0, 40), true]);
    expect([reply.slice(0, 40), (caught as InstanceType<typeof ExecReplyInvalid>).reason]).toEqual([reply.slice(0, 40), expect.stringContaining(why)]);
  }
});

test('190 MiB of tiny members is refused at the 33rd, in milliseconds (it held the event loop 13.8 s)', () => {
  const unit = enc(',"a":1');
  const b = new Uint8Array(190 * 1024 * 1024);
  b[0] = 0x7b; b.set(enc('"z":0'), 1);
  for (let o = 6; o + unit.length < b.length; o += unit.length) b.set(unit, o);
  const s = new ExecReplyScanner();
  const t0 = performance.now();
  for (let i = 0; i < b.length; i += 64 * 1024) s.push(b.subarray(i, i + 64 * 1024));
  expect(() => s.finish()).toThrow('more than 32 members');
  expect(performance.now() - t0).toBeLessThan(500);
});

test('a 171 MiB stdout is validated in one linear pass, in 64 KiB pushes as it arrives', () => {
  const n = 171 * 1024 * 1024;
  const pre = enc('{"ok":true,"stdout":"');
  const post = enc('\\n","exit_code":0}');
  const b = new Uint8Array(pre.length + n + post.length);
  b.set(pre);
  for (let i = 0; i < n; i++) b[pre.length + i] = 65 + (i % 26);
  b.set(post, pre.length + n);
  const s = new ExecReplyScanner();
  const t0 = performance.now();
  for (let i = 0; i < b.length; i += 64 * 1024) s.push(b.subarray(i, i + 64 * 1024));
  expect(s.finish()).toEqual({ ok: true, error: undefined });
  const ms = performance.now() - t0;
  console.log(`[exec-scan] 171 MiB stdout validated in ${ms.toFixed(0)} ms`);
  expect(ms).toBeLessThan(3000);
});

test('the answer goes out as views of the reply, at most 1 MiB each, settled once when it is all taken', async () => {
  const json = new Uint8Array(5 * 1024 * 1024 + 9);
  json.set(enc('{"ok":true,"stdout":"'));
  json.fill(0x41, 21, json.length - 2);
  json.set(enc('"}'), json.length - 2);
  const parts = execAnswerParts(scanExecReply(json), json, {});
  const settled: boolean[] = [];
  const seen: Uint8Array[] = [];
  for await (const c of largeReplyBody(parts, (f) => settled.push(f)) as any) seen.push(c);
  expect(seen.filter((c) => c.buffer === json.buffer).length).toBe(6);
  for (const c of seen) expect(c.byteLength).toBeLessThanOrEqual(1024 * 1024);
  expect(spliced(seen)).toBe(spliced(parts));
  expect(settled).toEqual([false]);
});

test('a client that cancels settles it once, as failed', async () => {
  const json = enc('{"ok":true,"stdout":"AAAA"}');
  const settled: boolean[] = [];
  const body = largeReplyBody(execAnswerParts(scanExecReply(json), json, {}), (f) => settled.push(f));
  const r = body.getReader();
  await r.read();
  await r.cancel();
  await r.cancel().catch(() => {});
  expect(settled).toEqual([true]);
});

test('a client that stops reading is cut and settled after the read-rate window (300 ms here, 30 s by default)', async () => {
  const json = new Uint8Array(8 * 1024 * 1024);
  json.set(enc('{"ok":true,"stdout":"'));
  json.fill(0x41, 21, json.length - 2);
  json.set(enc('"}'), json.length - 2);
  const settled: boolean[] = [];
  const r = largeReplyBody(execAnswerParts(scanExecReply(json), json, {}), (f) => settled.push(f)).getReader();
  await r.read();   // one slice, then nothing
  const t0 = Date.now();
  while (!settled.length && Date.now() - t0 < 3000) await Bun.sleep(20);
  expect(settled).toEqual([true]);
  await expect(r.read()).rejects.toThrow('minimum rate');
});
