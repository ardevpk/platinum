// POST /exec for an org with its own execOutputMaxMiB (config.ts
// orgExecOutputMaxBytes): output past the 16 MiB every other org is held to.
// A benchmark client reads a file with one exec, `base64 < file`, so a 64 MB
// file is ~85 MiB of stdout, and every read of 16 MB or more was a 413.
//
// Drives the REAL handler, the REAL invmAgent client (fetch, TLS, framing) and
// a stand-in host agent that answers as vsockrpc.go does: by default a new one
// (holds a frame to x-pt-max-reply-bytes, or 16 MiB without it, and names the
// cap it refused at), or an old one (16 MiB, the header ignored). The DB is
// stubbed; mock.module is process-global, so this file runs alone (CI: one
// process per file).
import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { createServer } from 'node:net';
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { hostA_CERT, hostA_KEY } from '../orgSecrets/testCerts';

const MiB = 1024 * 1024;

// Before any import that reads them.
const tmp = createServer();
await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
const port = (tmp.address() as { port: number }).port;
await new Promise<void>((r) => tmp.close(() => r()));
const caDir = mkdtempSync(join(tmpdir(), 'pt-exec-large-'));
writeFileSync(join(caDir, 'host.crt'), hostA_CERT);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
process.env.PT_VSOCK_PROXY_CA = join(caDir, 'host.crt');
// 600 MiB of large replies per process, at most 300 MiB and 2 replies of it
// one org's (execReplyBudget.ts), and a client cut after reading under its
// floor for 300 ms (30 s by default).
process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES = String(600 * MiB);
process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS = '300';
process.env.PT_EXEC_STREAM_KEEPALIVE_MS = '40'; // the streamed path's keepalive, shortened

let selectQueue: any[][] = [];
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
  then(resolve: any, reject: any) { return Promise.resolve(selectQueue.shift() ?? []).then(resolve, reject); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    // The host lookup of the vsock dial (and the activity bumps, which ignore it).
    execute: async () => [{ public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: true }],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));
let enqueued = 0;
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({ ...actualPolicy, enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; } }));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({ ...actualHelpers, waitForCommand: async () => ({ result: { ok: true }, errorMessage: null }) }));

const { sandboxesRoute } = await import('./sandboxes');
const { finishStreams, streamHolds, _resetStreamHoldsForTests } = await import('../streamHolds');
const { apiOnError } = await import('../apiOnError');
const { __setConfigValueForTest } = await import('../config');
const replyBudget = await import('../execReplyBudget');

const ORG = 'org_big';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);
const SBX = {
  id: 'sbx_big', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: {}, metadata: {}, language: 'python',
};

// ── the stand-in host agent ─────────────────────────────────────────────────
type Seen = { cap: string | undefined; frame: Record<string, unknown> };
const seen: Seen[] = [];
/** The guest's reply JSON for the next call. */
let guestReply: () => Uint8Array = () => json({ ok: true, stdout: '', exit_code: 0 });
/** How the host answers: 'new' (vsockrpc.go with this change), 'old' (before it), or a custom answer. */
let hostMode: 'new' | 'old' | ((res: ServerResponse) => void) = 'new';
let beforeAnswer: () => Promise<void> = async () => {};

function json(v: unknown): Uint8Array { return new TextEncoder().encode(JSON.stringify(v)); }
/** {"ok":true,"stdout":"<n bytes of a..z>","exit_code":0}, built without a JS string of n. */
function stdoutReply(n: number, extra = ''): Uint8Array {
  const pre = new TextEncoder().encode('{"ok":true,"stdout":"');
  const post = new TextEncoder().encode(`"${extra},"exit_code":0}`);
  const out = new Uint8Array(pre.length + n + post.length);
  out.set(pre, 0);
  for (let i = 0; i < n; i++) out[pre.length + i] = 97 + (i % 26);
  out.set(post, pre.length + n);
  return out;
}

async function writeSliced(res: ServerResponse, b: Uint8Array) {
  for (let i = 0; i < b.length; i += MiB) {
    if (!res.write(b.subarray(i, Math.min(b.length, i + MiB)))) await new Promise((r) => res.once('drain', r));
  }
}

let server: Server;
beforeAll(async () => {
  server = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      seen.push({ cap: req.headers['x-pt-max-reply-bytes'] as string | undefined, frame: JSON.parse(raw.subarray(4).toString('utf8')) });
      await beforeAnswer();
      if (typeof hostMode === 'function') return hostMode(res);
      const body = guestReply();
      const asked = Number(req.headers['x-pt-max-reply-bytes']);
      const named = hostMode === 'new' && Number.isSafeInteger(asked) && asked > 16 * MiB;
      const cap = named ? Math.min(asked, 256 * MiB) : 16 * MiB; // vsockrpc_largereply.go maxLargeReplyBytes
      if (body.length > cap) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        return res.end(`oversized framed reply ${body.length}${named ? ` > ${cap}` : ''}\n`);
      }
      const head = new Uint8Array(4);
      new DataView(head.buffer).setUint32(0, body.length, false);
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); // chunked, as the host's large writes are
      res.write(head);
      await writeSliced(res, body);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(caDir, { recursive: true, force: true });
});
beforeEach(() => {
  seen.length = 0; enqueued = 0; hostMode = 'new'; beforeAnswer = async () => {};
  replyBudget.__resetExecReplyBudgetForTest();
  __setConfigValueForTest('limits.org_overrides', {});
});

const setOrgMiB = (v: number | undefined) =>
  __setConfigValueForTest('limits.org_overrides', v === undefined ? {} : { [ORG]: { execOutputMaxMiB: v } });

const exec = async (cmd: string, timeout_ms = 30000) => {
  selectQueue = Array.from({ length: 8 }, () => [SBX]);
  const res = await app.request('/sbx_big/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', cmd], timeout_ms }) });
  return { res, body: await res.json() as any };
};

// The 413 every org has always had, word for word.
const USUAL_413 = {
  error: 'the command ran, but its output (stdout and stderr together) is larger than the 16 MiB one call can return, '
    + 'so it was not returned. Sending the call again runs the command again. Redirect the output to a file '
    + '(`cmd > /tmp/out.log 2>&1`) and download it with GET /v1/sandboxes/:id/files, or start it as a managed '
    + 'process (POST /v1/sandboxes/:id/processes) and page through its logs.',
  code: 'output_too_large',
  max_bytes: 16 * MiB,
};

// ── the largest read measured ─────────────────────────────────────────────
// A file is read with `[ -f p ] || exit 2; base64 < p` (GNU base64, 76-column
// lines). The largest test file is itself base64 text (178,956,972 bytes), so
// one exec returns 241,748,892 bytes of stdout: 3,139,596 lines of 76 + "\n",
// 244,888,488 bytes once each "\n" is escaped, a 244,888,525-byte frame
// (~233.5 MiB). Built here, never a fixture.
const enc8 = (t: string) => new TextEncoder().encode(t);
/** The guest's frame for `base64 < f` with `stdoutBytes` of output: full 76-column lines, then a partial one. */
function base64TextReply(stdoutBytes: number): Uint8Array {
  const pre = enc8('{"ok":true,"stdout":"');
  const post = enc8('","exit_code":0}');
  const lines = Math.floor(stdoutBytes / 77);
  const tail = stdoutBytes - lines * 77;               // the last line's characters, no newline
  const body = lines * 78 + tail;                        // each "\n" is two bytes, escaped
  const out = new Uint8Array(pre.length + body + post.length);
  out.set(pre);
  const o = pre.length;
  for (let i = 0; i < 76; i++) out[o + i] = 65 + (i % 26);
  out[o + 76] = 0x5c; out[o + 77] = 0x6e;               // \n
  for (let filled = 78; filled < lines * 78;) {         // double the filled run
    const n = Math.min(filled, lines * 78 - filled);
    out.copyWithin(o + filled, o, o + n);
    filled += n;
  }
  out.fill(0x51, o + lines * 78, o + body);
  out.set(post, o + body);
  return out;
}
/** A reply whose frame is exactly `frameBytes`. */
function base64TextFrame(frameBytes: number): Uint8Array {
  const body = frameBytes - 37;                          // the frame less its fixed JSON
  const lines = Math.floor(body / 78);
  return base64TextReply(lines * 77 + (body - lines * 78));
}

// Peak memory and wall time of that reply through the real path (fetch from
// the host, the validated and budgeted frame, the spliced answer read out by a
// client), Linux only: the high-water mark is reset with /proc/self/clear_refs.
// First in the file, while the process has not yet held (and freed) other
// large replies. Parse plus c.json of a 171 MiB frame, in a process holding
// only it, peaked at 707 MiB of RSS.
const canMeasure = (() => { try { writeFileSync('/proc/self/clear_refs', '5'); return true; } catch { return false; } })();
test('the largest read measured (241,748,892 bytes of stdout, a 233.5 MiB frame) passes whole under a 256 MiB cap', async () => {
  const { readFileSync } = await import('node:fs');
  const status = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(readFileSync('/proc/self/status', 'utf8'))![1]) * 1024;
  setOrgMiB(256);
  const frame = base64TextReply(241_748_892);
  expect(frame.length).toBe(244_888_525);
  guestReply = () => frame;
  const want = new Bun.CryptoHasher('sha256');
  want.update('{"result":'); want.update(frame); want.update('}');
  const wantSha = want.digest('hex');
  Bun.gc(true);
  const base = canMeasure ? status('VmRSS') : 0;
  if (canMeasure) writeFileSync('/proc/self/clear_refs', '5');
  const t0 = performance.now();
  selectQueue = Array.from({ length: 8 }, () => [SBX]);
  const res = await app.request('/sbx_big/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', '[ -f /tmp/f ] || exit 2; base64 < /tmp/f'], timeout_ms: 60000 }) });
  expect(res.status).toBe(200);
  const got = new Bun.CryptoHasher('sha256');
  let n = 0;
  for await (const c of res.body as any) { got.update(c); n += c.length; }
  const ms = performance.now() - t0;
  const peak = canMeasure ? status('VmHWM') - base : 0;
  console.log(`[exec-large] reply ${frame.length} B (${(frame.length / MiB).toFixed(1)} MiB, 241748892 B stdout): ${ms.toFixed(0)} ms, peak RSS +${(peak / MiB).toFixed(0)} MiB over ${(base / MiB).toFixed(0)} MiB`);
  expect(n).toBe(frame.length + 11);
  expect(got.digest('hex')).toBe(wantSha);
  expect(seen[0].cap).toBe(String(256 * MiB));
  // A guard against the parse + c.json path (~4x), not a fine measure: when
  // garbage is collected moves it. Held to the runtime the control plane runs
  // on (bunRuntime.ts refuses to boot below MIN_BUN_VERSION).
  const { MIN_BUN_VERSION } = await import('../bunRuntime');
  if (canMeasure && Bun.semver.satisfies(Bun.version, `>=${MIN_BUN_VERSION}`)) expect(peak).toBeLessThan(frame.length * 2);
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
}, 60000);

test('one byte over the org\'s cap is the usual 413, with that cap', async () => {
  setOrgMiB(234);
  const frame = base64TextFrame(234 * MiB + 1);
  expect(frame.length).toBe(234 * MiB + 1);
  guestReply = () => frame;
  const { res, body } = await exec('[ -f /tmp/f ] || exit 2; base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(234 * MiB);
  expect(body.error).toContain('larger than the 234 MiB one call can return');
  // At the cap exactly, it passes.
  guestReply = () => base64TextFrame(234 * MiB);
  const ok = await exec('[ -f /tmp/f ] || exit 2; base64 < /tmp/f');
  expect(ok.res.status).toBe(200);
  expect(ok.body.result.exit_code).toBe(0);
}, 60000);

test('an org without the setting: 16 MiB, the same request on the wire and the same 413 body', async () => {
  guestReply = () => stdoutReply(17 * MiB);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body).toEqual(USUAL_413);
  expect(seen).toHaveLength(1);
  expect(seen[0].cap).toBeUndefined();
  expect(Object.keys(seen[0].frame)).toEqual(['op', 'cmd', 'timeout_ms']);
  expect(enqueued).toBe(0);

  guestReply = () => json({ ok: true, stdout: 'hi\n', exit_code: 0 });
  const small = await exec('echo hi');
  expect(small.res.status).toBe(200);
  expect(small.body).toEqual({ result: { ok: true, stdout: 'hi\n', exit_code: 0 } });
});

test('an org with execOutputMaxMiB 192 gets a 64 MiB reply whole; the cap went to the host and the guest', async () => {
  setOrgMiB(192);
  guestReply = () => stdoutReply(64 * MiB);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/json');
  expect(body.result.ok).toBe(true);
  expect(body.result.exit_code).toBe(0);
  expect(body.result.stdout.length).toBe(64 * MiB);
  expect(body.result.stdout.slice(0, 26)).toBe('abcdefghijklmnopqrstuvwxyz');
  expect(Object.keys(body)).toEqual(['result']);
  expect(seen[0].cap).toBe(String(192 * MiB));
  expect(seen[0].frame.max_output_bytes).toBe(192 * MiB);
  // The reply's budget lease is gone once the response has been read.
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
});

test('a large reply that failed answers as the small path does: result, then error, then the clamp echo', async () => {
  setOrgMiB(64);
  // stderr carries the escapes a scan of the reply must step over.
  const raw = stdoutReply(20 * MiB, ',"stderr":"quote \\" and \\\\\\" <tag> \\u2028 \\"ok\\":true"');
  // ok:false, an error and timed_out, as a timed-out exec answers.
  const text = new TextDecoder().decode(raw).replace('{"ok":true', '{"ok":false').replace('"exit_code":0}', '"exit_code":-1,"error":"timeout","timed_out":true}');
  guestReply = () => new TextEncoder().encode(text);
  const { res, body } = await exec('cat big; sleep 100', 30000);
  expect(res.status).toBe(200);
  expect(Object.keys(body)).toEqual(['result', 'error']);
  expect(body).toEqual({ result: JSON.parse(text), error: 'timeout' });
});

test('over the org\'s own cap: 413 with that cap as max_bytes', async () => {
  setOrgMiB(20);
  guestReply = () => stdoutReply(25_000_000);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(20 * MiB);
  expect(body.error).toContain('larger than the 20 MiB one call can return');
  expect(enqueued).toBe(0);
});

test('a guest that holds the output to the cap answers small, and that is the same 413', async () => {
  setOrgMiB(192);
  guestReply = () => json({ ok: false, exit_code: 0, error: 'output_too_large', output_too_large: true, output_bytes: 250_000_000 });
  const { res, body } = await exec('base64 < /tmp/huge');
  expect(res.status).toBe(413);
  expect(body.max_bytes).toBe(192 * MiB);
  expect(body.error).toContain('192 MiB');
});

test('mixed versions: a host that predates the header holds the reply to 16 MiB and the org gets the usual 413', async () => {
  setOrgMiB(192);
  hostMode = 'old';
  guestReply = () => stdoutReply(64 * MiB); // a new guest sends it; the old host refuses it
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body).toEqual(USUAL_413);
  expect(enqueued).toBe(0);
  // An old guest ignores max_output_bytes: a new host still passes what fits the cap.
  hostMode = 'new';
  guestReply = () => stdoutReply(30 * MiB);
  expect((await exec('base64 < /tmp/f')).res.status).toBe(200);
});

/** `mib` of large replies held for another org (the budget's per-org share is 300 MiB here). */
const holdFor = (org: string, mib: number) => replyBudget.acquireExecReply(mib * MiB, undefined, org);

test('no room in the budget: 503 before the command runs, naming the budget; it runs again once there is room', async () => {
  setOrgMiB(192);
  const h1 = await holdFor('o1', 300);
  const h2 = await holdFor('o2', 290); // 590 of 600: no room for any reply over 16 MiB
  const held = () => { h1(); h2(); };
  guestReply = () => json({ ok: true, stdout: 'ran\n', exit_code: 0 });
  const { res, body } = await exec('echo ran');
  expect(res.status).toBe(503);
  expect(res.headers.get('retry-after')).toBe('1');
  expect(body).toMatchObject({ code: 'exec_output_budget_exhausted', retryable: true, command_ran: false, budget_where: 'control_plane', budget_bytes: 600 * MiB });
  expect(body.error).toContain('600 MiB');
  expect(body.error).toContain('not run');
  expect(seen).toHaveLength(0); // the host was never asked
  expect(enqueued).toBe(0);
  held();
  const again = await exec('echo ran');
  expect(again.res.status).toBe(200);
  expect(again.body.result.stdout).toBe('ran\n');
});

test("the host's budget refuses before the guest runs: the same 503, from the host", async () => {
  setOrgMiB(192);
  hostMode = (res) => {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('vsock-rpc: large reply budget full: 460000000 of 536870912 bytes held or waiting, this call may need 201326592; not run\n');
  };
  const { res, body } = await exec('echo x');
  expect(res.status).toBe(503);
  expect(body).toMatchObject({ code: 'exec_output_budget_exhausted', retryable: true, command_ran: false, budget_where: 'host' });
  expect(enqueued).toBe(0);
});

test('a large reply waits for room after the command; past the deadline it is a 503 that says the command ran', async () => {
  setOrgMiB(40);
  const a = await holdFor('o1', 200); // 200 of 600 in use: the command runs
  let b: (() => void) | undefined;
  // Meanwhile other orgs take 380 MiB: this 30 MiB reply no longer fits, and waits.
  beforeAnswer = async () => {
    const b1 = await holdFor('o2', 280); const b2 = await holdFor('o3', 100); b = () => { b1(); b2(); };
    // Room comes back only once the reply is waiting for it, however slow the box is.
    void until(() => replyBudget.execReplyBudgetStats().waiters > 0).then(() => a());
  };
  guestReply = () => stdoutReply(30 * MiB);
  const waited = await exec('base64 < /tmp/f');
  expect(waited.res.status).toBe(200);
  expect(waited.body.result.stdout.length).toBe(30 * MiB);
  expect(replyBudget.execReplyBudgetStats().waited).toBe(1);
  b!();

  const c = await holdFor('o1', 200);
  let d: (() => void) | undefined;
  beforeAnswer = async () => { const d1 = await holdFor('o2', 280); const d2 = await holdFor('o3', 100); d = () => { d1(); d2(); }; };
  const t0 = Date.now();
  const late = await exec('base64 < /tmp/f', 1000); // RPC deadline: 1 s + 2 s
  expect(late.res.status).toBe(503);
  expect(late.body).toMatchObject({ code: 'exec_output_budget_exhausted', retryable: false, command_ran: true });
  expect(late.body.error).toContain('the command ran');
  expect(Date.now() - t0).toBeLessThan(6000);
  expect(enqueued).toBe(0);
  c(); d!();
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
});

// ── a large reply that is not what the guest agent writes ─────────────────
// An org's guest can be anything. A reply over 16 MiB is validated as it
// arrives and refused unparsed (502 exec_reply_invalid) unless it is a flat,
// well-formed exec reply; its lease goes with it.
function tinyMembers(bytes: number): Uint8Array {
  const unit = new TextEncoder().encode(',"a":1');
  const b = new Uint8Array(bytes);
  b.set(new TextEncoder().encode('{"ok":true'));
  let o = 10;
  for (; o + unit.length + 1 <= bytes; o += unit.length) b.set(unit, o);
  b[o] = 0x7d;
  return b.subarray(0, o + 1);
}
const invalidReplies: Array<[string, () => Uint8Array]> = [
  ['a nested member', () => stdoutReply(20 * MiB, ',"x":[1]')],
  ['a raw newline inside stdout', () => { const r = stdoutReply(20 * MiB); r[30] = 0x0a; return r; }],
  ['an invalid UTF-8 byte inside stdout', () => { const r = stdoutReply(20 * MiB); r[30] = 0xff; return r; }],
  ['30 MiB of tiny members', () => tinyMembers(30 * MiB)],
];

for (const [label, reply] of invalidReplies) {
  test(`a large reply with ${label} is a 502, never parsed or passed on`, async () => {
    setOrgMiB(192);
    guestReply = reply;
    const t0 = Date.now();
    const { res, body } = await exec('base64 < /tmp/f');
    expect([res.status, body.code]).toEqual([502, 'exec_reply_invalid']);
    expect(body.error).toContain('the command ran');
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
    expect(enqueued).toBe(0);
  }, 30000);
}

// ── the streamed path (an org with execLongStream too, timeout_ms over 85 s) ──
// The 200 goes out before the command ends, then keepalive spaces, then the
// JSON body. A raw large reply is that body, written after the spaces, with no
// keepalive inside it (a space between two slices of stdout would change it).
const setStreamedOrg = (mib: number) =>
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { execOutputMaxMiB: mib, execLongStream: true } });
const execStreamed = async (cmd: string) => {
  selectQueue = Array.from({ length: 8 }, () => [SBX]);
  return app.request('/sbx_big/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', cmd], timeout_ms: 120000 }) });
};

test('streamed: a 64 MiB reply follows the keepalive spaces whole, as the synchronous answer would be', async () => {
  setStreamedOrg(192);
  beforeAnswer = () => Bun.sleep(200); // a command that runs long enough for keepalives
  guestReply = () => stdoutReply(64 * MiB);
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
  const text = await res.text();
  const lead = text.length - text.trimStart().length;
  expect(lead).toBeGreaterThan(1); // the first space and at least one keepalive
  const body = JSON.parse(text);
  expect(Object.keys(body)).toEqual(['result']);
  expect(body.result.ok).toBe(true);
  expect(body.result.stdout.length).toBe(64 * MiB);
  expect(body.result.stdout.includes(' ')).toBe(false);
  expect(seen[0].cap).toBe(String(192 * MiB));
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
});

/** Until `cond` holds or `ms` pass; the last reading either way. */
async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(20);
  return cond();
}

test('streamed: a client gone before the reply arrives leaves no lease behind', async () => {
  setStreamedOrg(192);
  beforeAnswer = () => Bun.sleep(300);
  guestReply = () => stdoutReply(64 * MiB);
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  await res.body!.cancel(); // the client goes away while the command still runs
  // The reply still arrives, is admitted, and must be let go.
  expect(await until(() => replyBudget.execReplyBudgetStats().admitted >= 1)).toBe(true);
  expect(await until(() => replyBudget.execReplyBudgetStats().heldBytes === 0)).toBe(true);
}, 15000);

test('streamed: a large reply that is not a flat exec reply is exec_reply_invalid in the 200 body', async () => {
  setStreamedOrg(192);
  guestReply = () => stdoutReply(20 * MiB, ',"x":{"y":1}');
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  const body = JSON.parse(await res.text());
  expect(body.code).toBe('exec_reply_invalid');
  expect(body.result).toBeUndefined();
  expect(await until(() => replyBudget.execReplyBudgetStats().heldBytes === 0)).toBe(true);
});

test('streamed: no room in the budget is a 503 before the 200, and nothing ran', async () => {
  setStreamedOrg(192);
  const h1 = await holdFor('o1', 300);
  const h2 = await holdFor('o2', 290);
  const held = () => { h1(); h2(); };
  const res = await execStreamed('sleep 100; echo x');
  expect(res.status).toBe(503);
  expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
  expect(res.headers.get('retry-after')).toBe('1');
  expect(await res.json()).toMatchObject({ code: 'exec_output_budget_exhausted', command_ran: false });
  expect(seen).toHaveLength(0);
  held();
});

test('streamed: over the org\'s cap is output_too_large with that cap, in the 200 body', async () => {
  setStreamedOrg(20);
  guestReply = () => stdoutReply(25_000_000);
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  const body = JSON.parse(await res.text());
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(20 * MiB);
});

// ── fairness and clients that stop reading ───────────────────────────────
const execResponse = (cmd: string, timeout_ms = 30000) => {
  selectQueue = Array.from({ length: 8 }, () => [SBX]);
  return app.request('/sbx_big/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', cmd], timeout_ms }) });
};

test('an org with 2 large replies held or waiting is refused before running', async () => {
  setOrgMiB(192);
  const m1 = await holdFor(ORG, 100);
  const m2 = await holdFor(ORG, 100);
  guestReply = () => json({ ok: true, stdout: 'ran\n', exit_code: 0 });
  const { res, body } = await exec('echo ran');
  expect(res.status).toBe(503);
  expect(body).toMatchObject({ code: 'exec_output_budget_exhausted', command_ran: false });
  expect(body.error).toContain('held or waiting');
  expect(seen).toHaveLength(0);
  m1();
  expect((await exec('echo ran')).res.status).toBe(200);
  m2();
});

test('while one of its large replies is held, the org\'s small commands still run (nothing is charged up front)', async () => {
  setOrgMiB(192);
  const mine = await holdFor(ORG, 120); // 120 + a 192 MiB cap would pass the 300 MiB share
  guestReply = () => json({ ok: true, stdout: 'hi\n', exit_code: 0 });
  const { res, body } = await exec('echo hi');
  expect(res.status).toBe(200);
  expect(body.result.stdout).toBe('hi\n');
  mine();
});

test('another org\'s reply waiting for its share never holds up this org\'s reply', async () => {
  setOrgMiB(192);
  const o1 = await holdFor('o1', 250);
  const ctl = new AbortController();
  const o1Waits = replyBudget.acquireExecReply(100 * MiB, ctl.signal, 'o1').catch(() => null); // 350 > o1's 300: waits
  guestReply = () => stdoutReply(64 * MiB);
  const { res, body } = await exec('base64 < /tmp/f', 1000);
  expect(res.status).toBe(200);
  expect(body.result.stdout.length).toBe(64 * MiB);
  ctl.abort(); await o1Waits; o1();
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
});

test('a reply past its org\'s share waits in its own org\'s line; past the deadline, 503 with the command run', async () => {
  setOrgMiB(192);
  const mine = await holdFor(ORG, 250);
  guestReply = () => stdoutReply(64 * MiB); // 250 + 64 > 300
  const { res, body } = await exec('base64 < /tmp/f', 1000);
  expect(res.status).toBe(503);
  expect(body).toMatchObject({ code: 'exec_output_budget_exhausted', command_ran: true });
  mine();
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBe(0);
});

test('a client that stops reading a large reply is cut after the read-rate window, and its lease released', async () => {
  setOrgMiB(192);
  guestReply = () => stdoutReply(64 * MiB);
  const res = await execResponse('base64 < /tmp/f');
  expect(res.status).toBe(200);
  const r = res.body!.getReader();
  await r.read(); // one slice, then nothing
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBeGreaterThan(64 * MiB);
  expect(await until(() => replyBudget.execReplyBudgetStats().heldBytes === 0, 3000)).toBe(true);
  await expect((async () => { for (;;) { const { done } = await r.read(); if (done) return 'done'; } })()).rejects.toThrow();
}, 15000);

test('streamed: a client that stops reading the large reply is cut too', async () => {
  setStreamedOrg(192);
  guestReply = () => stdoutReply(64 * MiB);
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  const r = res.body!.getReader();
  // Read past the keepalive spaces into the reply, then stop.
  for (;;) { const { value } = await r.read(); if (value && value.some((b: number) => b !== 0x20)) break; }
  expect(replyBudget.execReplyBudgetStats().heldBytes).toBeGreaterThan(64 * MiB);
  expect(await until(() => replyBudget.execReplyBudgetStats().heldBytes === 0, 3000)).toBe(true);
  await expect((async () => { for (;;) { const { done } = await r.read(); if (done) return 'done'; } })()).rejects.toThrow();
}, 15000);

test('streamed: the drain cuts a large reply that is still going out, so a deploy never waits on it', async () => {
  setStreamedOrg(192);
  guestReply = () => stdoutReply(64 * MiB);
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  const r = res.body!.getReader();
  let body = 0;
  try {
    // A client reading well above the floor; the drain comes 2 MiB into the reply.
    let cut: unknown = null;
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (value && value.some((b: number) => b !== 0x20)) body += value.length;
        if (body >= 2 * MiB && !streamsFinishingCalled) { streamsFinishingCalled = true; finishStreams(); }
        await Bun.sleep(5);
      }
    } catch (e) { cut = e; }
    expect(cut).not.toBeNull();
    expect(body).toBeLessThan(64 * MiB);
    expect(streamHolds()).toBe(0);
    expect(await until(() => replyBudget.execReplyBudgetStats().heldBytes === 0, 2000)).toBe(true);
  } finally {
    streamsFinishingCalled = false;
    _resetStreamHoldsForTests();
  }
}, 15000);
let streamsFinishingCalled = false;
