// The display stream's guest side (screen.cjs), as the headful supervisor runs it: preloaded into a
// node process that serves upgrades of its own (standing in for the CDP proxy), with a stand-in
// for the display server's RFB socket. A WebSocket on /.pt/screen is bridged byte for byte; every
// other path, and every other spelling of this one, goes to the proxy; a page of the browser
// itself (an Origin from inside the guest) is refused; text and unmasked frames close it; a fourth
// stream is refused; one stream owns the display's input at a time.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';

// /tmp, not tmpdir(): a Unix socket's path holds at most 107 bytes.
const dir = mkdtempSync('/tmp/pt-screen-');
const SOCKET = join(dir, 'rfb');
let display: net.Server;
let proxy: ReturnType<typeof Bun.spawn>;
let port = 0;
/** What the stand-in display received, in order, and per connection. */
const received: Buffer[] = [];
const conns: Buffer[][] = [];

beforeAll(async () => {
  // The display: greets as Xvnc does, then echoes, so a test sees what reached it.
  display = net.createServer((c) => {
    const mine: Buffer[] = [];
    conns.push(mine);
    c.write('RFB 003.008\n');
    c.on('data', (d: Buffer) => { received.push(d); mine.push(d); c.write(d); });
    c.on('error', () => {});
  });
  await new Promise<void>((r) => display.listen(SOCKET, r));
  // The proxy: any other upgrade is its, answered with a marker status.
  const js = `const http=require('http');const st=require(process.env.SCREEN_CJS).stats;`
    + `const s=http.createServer((q,r)=>{if(q.url==='/stats')return r.end(JSON.stringify(st()));r.writeHead(404).end()});`
    + `s.on('upgrade',(q,c)=>{c.end('HTTP/1.1 418 CDP proxy\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n')});`
    + `s.listen(0,'127.0.0.1',()=>console.log('port',s.address().port));`;
  proxy = Bun.spawn(['node', '-e', js], {
    env: { ...process.env, NODE_OPTIONS: `--require=${join(import.meta.dir, 'screen.cjs')}`, SCREEN_CJS: join(import.meta.dir, 'screen.cjs'), PT_SCREEN_SOCKET: SOCKET },
    stdout: 'pipe', stderr: 'inherit',
  });
  const reader = (proxy.stdout as ReadableStream<Uint8Array>).getReader();
  let out = '';
  while (!/port (\d+)/.test(out)) { const { value } = await reader.read(); out += new TextDecoder().decode(value); }
  port = Number(/port (\d+)/.exec(out)![1]);
});
afterAll(() => { proxy?.kill(); display?.close(); rmSync(dir, { recursive: true, force: true }); });

/** A raw upgrade: the status line the server answers. */
async function upgrade(path: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1', () => {
      c.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`
        + `Sec-WebSocket-Version: 13\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    });
    let b = '';
    c.on('data', (d) => { b += d.toString('latin1'); if (b.includes('\r\n')) { resolve(b.split('\r\n')[0]!); c.destroy(); } });
    c.on('error', () => resolve('error'));
  });
}

test('/.pt/screen is bridged to the display: binary both ways, subprotocol "binary", no text frame', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/.pt/screen?t=x`, ['binary']);
  ws.binaryType = 'arraybuffer';
  const got: (string | Uint8Array)[] = [];
  const opened = new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (e) => got.push(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
  await opened;
  expect(ws.protocol).toBe('binary');
  ws.send(new TextEncoder().encode('RFB 003.008\n'));
  for (let i = 0; i < 100 && got.filter((m) => typeof m !== 'string').length < 2; i++) await Bun.sleep(20);
  const bin = Buffer.concat(got.filter((m): m is Uint8Array => typeof m !== 'string'));
  expect(bin.toString()).toBe('RFB 003.008\nRFB 003.008\n');
  expect(Buffer.concat(received).toString()).toBe('RFB 003.008\n');
  await Bun.sleep(200);
  expect(got.some((m) => typeof m === 'string')).toBe(false);
  ws.close();
});

test('every other path, and every other spelling of this one, is the CDP proxy\'s', async () => {
  for (const p of ['/', '/devtools/browser/x', '/.pt/screen/', '/.pt/%73creen', '//.pt/screen', '/.PT/screen', '/.pt/screenx', '/x/../.pt/screen']) {
    expect(await upgrade(p)).toBe('HTTP/1.1 418 CDP proxy');
  }
  expect(await upgrade('/.pt/screen')).toBe('HTTP/1.1 101 Switching Protocols');
});

test('a page of the browser itself (an Origin, from inside the guest) is refused, as the proxy refuses it', async () => {
  expect(await upgrade('/.pt/screen', { Origin: 'https://evil.example' })).toBe('HTTP/1.1 403 Forbidden');
  expect(await upgrade('/.pt/screen', { 'Sec-WebSocket-Version': '8' })).not.toBe('HTTP/1.1 101 Switching Protocols');
});

test('a text frame closes the stream (RFB is binary); so does an unmasked frame', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/.pt/screen`);
  const closed = new Promise<CloseEvent>((r) => { ws.onclose = r; });
  await new Promise((r) => { ws.onopen = r; });
  ws.send('{"id":1,"method":"Runtime.evaluate"}');
  expect((await closed).code).toBe(1003);

  const raw = net.connect(port, '127.0.0.1');
  let b = Buffer.alloc(0);
  raw.on('data', (d: Buffer) => { b = Buffer.concat([b, d]); });
  raw.write('GET /.pt/screen HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  for (let i = 0; i < 100 && !b.includes('\r\n\r\n'); i++) await Bun.sleep(10);
  raw.write(Buffer.from([0x82, 0x01, 0x41]));   // binary, unmasked
  for (let i = 0; i < 100 && !b.includes(Buffer.from([0x88])); i++) await Bun.sleep(10);
  const at = b.indexOf(Buffer.from([0x88]));
  expect(at).toBeGreaterThan(0);
  expect(b.readUInt16BE(at + 2)).toBe(1002);
  raw.destroy();
});

/** A stream through the handshake, as the control plane relays one: its socket and its display connection's bytes. */
async function stream() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/.pt/screen`);
  ws.binaryType = 'arraybuffer';
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  await Bun.sleep(50);
  const mine = conns.at(-1)!;
  ws.send(new TextEncoder().encode('RFB 003.008\n'));
  ws.send(Uint8Array.of(1));
  ws.send(Uint8Array.of(1));
  return { ws, mine };
}
const keyMsg = (k: number, down: boolean) => { const b = new Uint8Array(8); b[0] = 4; b[1] = down ? 1 : 0; new DataView(b.buffer).setUint32(4, k); return b; };
const seenKeys = (mine: Buffer[]) => { const all = Buffer.concat(mine); const out: number[] = []; for (let i = 14; i + 8 <= all.length; i++) if (all[i] === 4 && all[i + 2] === 0 && all[i + 3] === 0) { out.push(all.readUInt32BE(i + 4)); i += 7; } return out; };

test('one stream owns the input: another stream\'s keys go nowhere until the owner leaves; pixels go to both', async () => {
  const a = await stream(), b = await stream();
  // A takes the input with its first key; B's key, sent while A holds it, is dropped.
  a.ws.send(keyMsg(0x61, true)); a.ws.send(keyMsg(0x61, false));
  // Two sockets race: B's keys go after the bridge has read A's.
  await Bun.sleep(150);
  b.ws.send(keyMsg(0x62, true)); b.ws.send(keyMsg(0x62, false));
  // Non-input messages of both go on (an update request).
  b.ws.send(Uint8Array.of(3, 1, 0, 0, 0, 0, 7, 128, 4, 56));
  await Bun.sleep(200);
  expect(seenKeys(a.mine)).toEqual([0x61, 0x61]);
  expect(seenKeys(b.mine)).toEqual([]);
  expect(Buffer.concat(b.mine).includes(Buffer.from([3, 1, 0, 0, 0, 0, 7, 128, 4, 56]))).toBe(true);
  // A leaves: B's next key takes the input.
  a.ws.close();
  await Bun.sleep(200);
  b.ws.send(keyMsg(0x63, true)); b.ws.send(keyMsg(0x63, false));
  await Bun.sleep(200);
  expect(seenKeys(b.mine)).toEqual([0x63, 0x63]);
  // An unknown message type closes the stream: its boundaries cannot be read.
  const closed = new Promise<CloseEvent>((r) => { b.ws.onclose = r; });
  b.ws.send(Uint8Array.of(255, 0, 0, 0));
  expect((await closed).code).toBe(1008);
});

const stats = async () => (await fetch(`http://127.0.0.1:${port}/stats`)).json() as Promise<{ streams: number; owned: boolean }>;

test('at most three streams at once: a fourth answers 429, and one frees a place when it closes', async () => {
  expect(await stats()).toEqual({ streams: 0, owned: false });
  const s = [await stream(), await stream(), await stream()];
  expect(await upgrade('/.pt/screen')).toBe('HTTP/1.1 429 Too Many Requests');
  s[0]!.ws.close();
  await Bun.sleep(200);
  expect(await upgrade('/.pt/screen')).toBe('HTTP/1.1 101 Switching Protocols');
  for (const x of s.slice(1)) x.ws.close();
  await Bun.sleep(300);
});

test('a client that hangs up with its request frees its place: twelve of them, and the next still opens', async () => {
  // From node, whose socket.end(request) sends the request and the FIN in one segment, so the
  // bridge reads the hang-up before its display connection is up (Bun's client sends them apart).
  const js = `const net=require('net');const req=${JSON.stringify('GET /.pt/screen HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')};`
    + `(async()=>{for(let i=0;i<12;i++){const c=net.connect(${port},'127.0.0.1',()=>{if(i%2)c.end(req);else{c.write(req);c.destroy()}});`
    + `c.on('error',()=>{});c.on('data',()=>{});await new Promise((r)=>setTimeout(r,100))}process.exit(0)})()`;
  expect(await Bun.spawn(['node', '-e', js], { stdout: 'ignore', stderr: 'inherit' }).exited).toBe(0);
  await Bun.sleep(500);
  expect(await stats()).toEqual({ streams: 0, owned: false });
  expect(await upgrade('/.pt/screen')).toBe('HTTP/1.1 101 Switching Protocols');
  await Bun.sleep(200);
  expect((await stats()).streams).toBe(0);
});

test('the display gone: the upgrade answers 503', async () => {
  // Stops listening at once (its callback would wait for every connection it ever took).
  display.close();
  rmSync(SOCKET, { force: true });
  expect(await upgrade('/.pt/screen')).toBe('HTTP/1.1 503 Service Unavailable');
});
