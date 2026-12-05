// /exec's spliced answer for a reply over 16 MiB (execLargeReply.ts) must be
// the JSON value c.json({ result, error: result.ok ? undefined : result.error,
// ...clamp }) writes, keys in the same order, for every reply a guest sends.
import { expect, test } from 'bun:test';
import { execAnswerParts, partsStream, scanExecReplyHead } from './execLargeReply';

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
  '{"ok":false,"stdout":"say \\"ok\\":true and \\\\","error":"a \\"quoted\\" \\u2028 error","exit_code":1}',
  '{"stdout":"\\\\\\\\\\"","ok":false,"exit_code":127,"error":"exec: \\"nope\\": executable file not found in $PATH"}',
  ' { "ok" : true , "stdout" : "spaced" , "exit_code" : 0 } ',
  '{"exit_code":0,"stdout":"no ok key at all"}',
  '{}',
];

test('the spliced answer is the value c.json writes, keys in order, with and without the clamp echo', () => {
  for (const reply of replies) {
    for (const extra of [{}, { timeout_ms: 1234, timeout_ms_clamped: true }]) {
      const parts = execAnswerParts(enc(reply), extra);
      expect([reply, parts !== null]).toEqual([reply, true]);
      const got = spliced(parts!);
      expect([reply, JSON.parse(got)]).toEqual([reply, JSON.parse(viaCJson(reply, extra))]);
      expect([reply, Object.keys(JSON.parse(got))]).toEqual([reply, Object.keys(JSON.parse(viaCJson(reply, extra)))]);
      // The guest's bytes go out as they are.
      expect(got.includes(reply)).toBe(true);
    }
  }
});

test('ok and error are read out of the top level only', () => {
  expect(scanExecReplyHead(enc('{"ok":false,"stdout":"\\"ok\\":true,\\"error\\":\\"no\\"","error":"real"}'))).toEqual({ ok: false, error: 'real' });
});

test('anything but a flat object is left to a whole parse', () => {
  for (const bad of ['', '[]', '{"ok":true', '{"ok":true}}', '{"ok":true} x', '{"a":{"b":1}}', '{"a":[1]}', '{"ok":tru}', '{"s":"unterminated}', '{ok:true}', '{"ok":true,}']) {
    expect([bad, scanExecReplyHead(enc(bad))]).toEqual([bad, null]);
    expect([bad, execAnswerParts(enc(bad), {})]).toEqual([bad, null]);
  }
});

test('a 64 MiB string is skipped, not decoded, and the parts stream out uncopied', async () => {
  const n = 64 * 1024 * 1024;
  const reply = new Uint8Array(n + 40);
  const pre = enc('{"ok":true,"stdout":"');
  reply.set(pre);
  reply.fill(0x41, pre.length, pre.length + n);
  const post = enc('","exit_code":0}');
  reply.set(post, pre.length + n);
  const json = reply.subarray(0, pre.length + n + post.length);
  const t0 = performance.now();
  const parts = execAnswerParts(json, {})!;
  expect(performance.now() - t0).toBeLessThan(500);
  expect(parts[1]).toBe(json);
  const seen: Uint8Array[] = [];
  for await (const c of partsStream(parts) as any) seen.push(c);
  expect(seen.map((c) => c.length)).toEqual([10, json.length, 1]);
  expect(seen[1].buffer).toBe(reply.buffer);
});
