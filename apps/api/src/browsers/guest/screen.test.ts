// The display stream's guest side (screen.cjs), as the headful supervisor runs it: preloaded into a
// node process that serves upgrades of its own (standing in for the CDP proxy), with a stand-in
// for the display server's RFB socket. A WebSocket on /.pt/screen is bridged byte for byte; every
// other path, and every other spelling of this one, goes to the proxy; a page of the browser
// itself (an Origin from inside the guest) is refused; text and unmasked frames close it.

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
/** What the stand-in display received, in order. */
const received: Buffer[] = [];

beforeAll(async () => {
  // The display: greets as Xvnc does, then echoes, so a test sees what reached it.
  display = net.createServer((c) => {
    c.write('RFB 003.008\n');
    c.on('data', (d: Buffer) => { received.push(d); c.write(d); });
    c.on('error', () => {});
  });
  await new Promise<void>((r) => display.listen(SOCKET, r));
  // The proxy: any other upgrade is its, answered with a marker status.
  const js = `const http=require('http');const s=http.createServer((q,r)=>{r.writeHead(404).end()});`
    + `s.on('upgrade',(q,c)=>{c.end('HTTP/1.1 418 CDP proxy\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n')});`
    + `s.listen(0,'127.0.0.1',()=>console.log('port',s.address().port));`;
  proxy = Bun.spawn(['node', '-e', js], {
    env: { ...process.env, NODE_OPTIONS: `--require=${join(import.meta.dir, 'screen.cjs')}`, PT_SCREEN_SOCKET: SOCKET, PT_CHROMIUM_PORT: '1' },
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

test('/.pt/screen is bridged to the display: binary both ways, subprotocol "binary", and the page rectangle as text', async () => {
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
  // No Chromium here: the rectangle is empty, so a control link presses nowhere.
  for (let i = 0; i < 100 && !got.some((m) => typeof m === 'string'); i++) await Bun.sleep(20);
  expect(JSON.parse(got.find((m): m is string => typeof m === 'string')!)).toEqual({ pt: 'page', x: 0, y: 0, w: 0, h: 0 });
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

test('the display gone: the upgrade answers 503', async () => {
  // Stops listening at once (its callback would wait for every connection it ever took).
  display.close();
  rmSync(SOCKET, { force: true });
  expect(await upgrade('/.pt/screen')).toBe('HTTP/1.1 503 Service Unavailable');
});
