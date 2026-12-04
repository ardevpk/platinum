// The session recorder (recorder.cjs) run for real: a local Chromium with the guest's switches,
// fingerprint and CDP proxy, a client that does what Playwright does (Runtime on its page), and
// ffmpeg. It proves a page sees nothing of the recorder (its own view of itself, the client's view
// of the browser, and the client's own screencast are the same with the recorder running), that the
// recording is a valid H.264 MP4 of the agent's tab that follows it to a new tab, that a hold ends
// the recording and records nothing until it is released, that a killed recorder's recording is
// kept up to its last whole fragment, and that a tab redrawing without pause is taken at the poll
// rate rather than the page's. The hold and release are the very commands the control plane runs
// (recordingGuest.ts), pointed at a temporary directory.
// Skipped where no Chromium or no ffmpeg is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';
import { holdCmd, releaseCmd } from '../recordingGuest';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const ffmpeg = Bun.which('ffmpeg'), ffprobe = Bun.which('ffprobe');
const skip = !chrome || !ffmpeg || !ffprobe;
const PORT = 43000 + Math.floor(Math.random() * 2000);
const root = mkdtempSync(join(tmpdir(), 'pt-rec-e2e-'));
const profile = join(root, 'profile');
const procs: { kill: (s?: number) => void }[] = [];
afterAll(() => { for (const p of procs) { try { p.kill(9); } catch { /* gone */ } } rmSync(root, { recursive: true, force: true }); });

// ── the site ────────────────────────────────────────────────────────────────

const PAGES: Record<string, string> = {
  '/still': '<title>still</title><body style="margin:0;background:#0000ff"><h1 style="color:#fff">still</h1></body>',
  '/anim': '<title>anim</title><body style="margin:0;background:#fff"><div id=b style="width:300px;height:300px;background:#ff0000;position:absolute"></div>'
    + '<script>let x=0;setInterval(()=>{x=(x+9)%900;b.style.left=x+"px"},50)</script></body>',
  '/probe': '<title>probe</title><body><p>probe</p></body>',
};
let site: ReturnType<typeof Bun.serve>;

// ── a CDP client through the proxy ──────────────────────────────────────────

type Client = { send: (m: string, p?: object, s?: string) => Promise<any>; events: any[]; close: () => void };
async function client(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>(); const events: any[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, events, close: () => w.close() };
}

// ── the recorder ────────────────────────────────────────────────────────────

const RECORDER = join(import.meta.dir, 'recorder.cjs');
type Recorder = { dir: string; proc: ReturnType<typeof Bun.spawn>; stop: (sig?: number) => Promise<void> };
async function startRecorder(name: string, extra: object = {}, dir = join(root, name)): Promise<Recorder> {
  mkdirSync(dir, { recursive: true });
  const cfg = join(root, `${name}.json`);
  writeFileSync(cfg, JSON.stringify({ dir, chromiumPort: PORT + 1, chunkMs: 1500, ffmpeg, ...extra }));
  rmSync(join(dir, '.ready'), { force: true });
  // Its own process group, so a kill takes its ffmpeg too.
  const proc = Bun.spawn(['setsid', 'node', RECORDER, cfg], { stdout: 'ignore', stderr: 'inherit' });
  procs.push(proc);
  for (let i = 0; i < 100 && !existsSync(join(dir, '.ready')); i++) await Bun.sleep(100);
  expect(existsSync(join(dir, '.ready'))).toBe(true);
  return {
    dir, proc,
    stop: async (sig = 15) => { try { process.kill(-proc.pid, sig); } catch { /* gone */ } await proc.exited; },
  };
}
const recordings = (dir: string) => readdirSync(dir).filter((n) => /^\d{13}-[0-9a-z]{4}$/.test(n)).sort();
const meta = (dir: string, id: string) => JSON.parse(readFileSync(join(dir, id, 'meta.json'), 'utf8'));
/** The recording's chunks joined: the MP4 the control plane serves. */
function mp4Of(dir: string, id: string): string {
  const chunks = readdirSync(join(dir, id)).filter((f) => /^\d{6}\.m4s$/.test(f)).sort();
  const out = join(root, `${id}.mp4`);
  writeFileSync(out, Buffer.concat(chunks.map((c) => readFileSync(join(dir, id, c)))));
  return out;
}
function probe(file: string): { codec: string; width: number; height: number; frames: number; duration: number } {
  const r = Bun.spawnSync([ffprobe!, '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames:format=duration', '-of', 'json', file]);
  const j = JSON.parse(r.stdout.toString());
  const s = j.streams[0];
  return { codec: s.codec_name, width: s.width, height: s.height, frames: Number(s.nb_read_frames), duration: Number(j.format.duration) };
}
/** The average colour of the frame shown at `t` seconds (ffmpeg scales it to one pixel). */
function colourAt(file: string, t: number): [number, number, number] {
  const r = Bun.spawnSync([ffmpeg!, '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const b = r.stdout;
  return [b[0], b[1], b[2]];
}
const run = (cmd: string[]) => Bun.spawnSync(cmd).exitCode;

let agent: Client;
let tab = '';
let session = '';

beforeAll(async () => {
  if (skip) return;
  site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => new Response(PAGES[new URL(req.url).pathname] ?? 'not found', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('rec-e2e', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${PORT + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  }));
  let c: Client | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await client(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  agent = c!;
  const { targetInfos } = await agent.send('Target.getTargets');
  tab = targetInfos.find((t: any) => t.type === 'page').targetId;
  ({ sessionId: session } = await agent.send('Target.attachToTarget', { targetId: tab, flatten: true }));
  await agent.send('Runtime.enable', {}, session);
  await agent.send('Page.enable', {}, session);
}, 30_000);

const go = async (path: string) => { await agent.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, session); await Bun.sleep(400); };

// What a page can learn about itself, and what the client sees of the browser.
const SELF = `(async () => {
  let hit = 0; const was = Error.prepareStackTrace;
  Error.prepareStackTrace = () => { hit++; return ''; };
  console.log(new Error('a')); console.log({ e: new Error('b') });
  Error.prepareStackTrace = was;
  const raf = await new Promise((r) => { let n = 0; const f = () => { n++; requestAnimationFrame(f); }; requestAnimationFrame(f); setTimeout(() => r(n), 1000); });
  return {
    hit, raf, globals: Object.getOwnPropertyNames(window).length, symbols: Object.getOwnPropertySymbols(window).length,
    scripts: document.scripts.length, frames: window.frames.length, resources: performance.getEntriesByType('resource').length,
    hidden: document.hidden, visibility: document.visibilityState, focus: document.hasFocus(), webdriver: navigator.webdriver,
    size: [innerWidth, innerHeight, outerWidth, outerHeight, screen.width, screen.height, screen.availHeight, devicePixelRatio],
    ua: navigator.userAgent,
  };
})()`;
async function look() {
  await go('/probe');
  const before = agent.events.length;
  await agent.send('Page.reload', {}, session);
  await Bun.sleep(600);
  const contexts = agent.events.slice(before).filter((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === session).length;
  const self = (await agent.send('Runtime.evaluate', { expression: SELF, awaitPromise: true, returnByValue: true }, session)).result.value;
  const targets = (await agent.send('Target.getTargets')).targetInfos.map((t: any) => `${t.type}:${t.url}`).sort();
  return { self, contexts, targets };
}

test.skipIf(skip)('a page sees nothing of the recorder: its view of itself, the client\'s view of the browser and its screencast are the same', async () => {
  const without = await look();
  const r = await startRecorder('stealth');
  await go('/anim');
  await Bun.sleep(1500);
  const withIt = await look();
  // The client's own screencast still gets frames beside the recorder's.
  await go('/anim');
  await agent.send('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 640, maxHeight: 400 }, session);
  let frames = 0;
  for (let i = 0; i < 40 && frames < 3; i++) {
    await Bun.sleep(100);
    for (const e of agent.events.splice(0)) if (e.method === 'Page.screencastFrame' && e.sessionId === session) { frames++; await agent.send('Page.screencastFrameAck', { sessionId: e.params.sessionId }, session); }
  }
  await agent.send('Page.stopScreencast', {}, session);
  await r.stop();
  const recs = recordings(r.dir);
  expect(recs.length).toBeGreaterThanOrEqual(1);
  console.log(`[recorder e2e] page view without/with recorder: raf ${without.self.raf}/${withIt.self.raf}, contexts ${without.contexts}/${withIt.contexts}, `
    + `targets ${without.targets.length}/${withIt.targets.length}; client screencast frames beside it: ${frames}; recordings: ${recs.length}`);

  const { raf: rafWithout, ...selfWithout } = without.self;
  const { raf: rafWith, ...selfWith } = withIt.self;
  expect(selfWith).toEqual(selfWithout);
  expect(withIt.self.hit).toBe(0);
  // The page keeps drawing at its own rate (60 Hz, give or take a frame or two of timer jitter).
  expect(Math.abs(rafWith - rafWithout)).toBeLessThanOrEqual(6);
  expect(withIt.contexts).toBe(without.contexts);
  expect(withIt.targets).toEqual(without.targets);
  expect(frames).toBeGreaterThanOrEqual(3);
}, 60_000);

test.skipIf(skip)('the recording is an H.264 MP4 of the agent\'s tab, following it to a new tab, timed as it happened', async () => {
  await go('/probe');
  const r = await startRecorder('follow');
  const t0 = Date.now();
  await go('/anim');
  await Bun.sleep(3000);
  const { targetId } = await agent.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/still` });
  await Bun.sleep(2500);
  await r.stop();
  const wall = (Date.now() - t0) / 1000;
  await agent.send('Target.closeTarget', { targetId });
  const [id] = recordings(r.dir);
  const m = meta(r.dir, id!);
  expect(m.end_reason).toBe('stopped');
  expect(m.chunks).toBeGreaterThanOrEqual(2);
  const file = mp4Of(r.dir, id!);
  const p = probe(file);
  console.log(`[recorder e2e] follow: ${JSON.stringify(p)} over ${wall.toFixed(1)} s, ${m.chunks} chunks, ${m.bytes} bytes, ${m.frames} frames`);
  expect(p.codec).toBe('h264');
  expect(p.width % 2 + p.height % 2).toBe(0);
  expect(p.width).toBeLessThanOrEqual(1280);
  expect(p.height).toBeLessThanOrEqual(800);
  expect(p.frames).toBeGreaterThanOrEqual(10);
  expect(Math.abs(p.duration - wall)).toBeLessThan(1.5);
  // The animation's frames are red on white; the last frame is the new tab's blue.
  const [rr, , bb] = colourAt(file, 1.5);
  expect(rr).toBeGreaterThan(bb);
  const [r2, , b2] = colourAt(file, p.duration - 0.2);
  expect(b2).toBeGreaterThan(200);
  expect(r2).toBeLessThan(60);
}, 60_000);

test.skipIf(skip)('a hold ends the recording and nothing is recorded until it is released; released, a new recording starts', async () => {
  await go('/anim');
  const r = await startRecorder('hold');
  await Bun.sleep(1500);
  const recJs = join(root, 'rec.js');
  writeFileSync(recJs, '// the recorder is installed');
  const asHere = (cmd: string[]) => cmd.map((a) => a === '/var/lib/pt-browser-launch/rec.js' ? recJs
    : a === '/var/lib/pt-recorder/hold' ? join(r.dir, 'hold') : a === '/var/lib/pt-recorder/held' ? join(r.dir, 'held') : a);
  const held = run(asHere(holdCmd({ until: Date.now() + 60_000, reason: 'handoff', nonce: 'hnd_e2e' }, 10)));
  expect(held).toBe(0);
  const [first] = recordings(r.dir);
  // Acknowledged only once the recording is ended and all in chunks.
  expect(meta(r.dir, first!).end_reason).toBe('handoff');
  expect(existsSync(join(r.dir, first!, 'open.part'))).toBe(false);
  await Bun.sleep(2000);
  expect(recordings(r.dir)).toEqual([first!]);
  expect(run(asHere(releaseCmd('hnd_e2e')))).toBe(0);
  expect(existsSync(join(r.dir, 'hold'))).toBe(false);
  for (let i = 0; i < 30 && recordings(r.dir).length < 2; i++) await Bun.sleep(100);
  expect(recordings(r.dir).length).toBe(2);
  // A recorder that is not installed acknowledges nothing and holds nothing: exit 2.
  rmSync(recJs);
  expect(run(asHere(holdCmd({ until: Date.now() + 60_000, reason: 'paused', nonce: 'p2' }, 1)))).toBe(2);
  await r.stop();
  expect(probe(mp4Of(r.dir, first!)).codec).toBe('h264');
}, 60_000);

test.skipIf(skip)('a recorder killed mid-recording keeps it to its last whole fragment; the next start ends it as interrupted', async () => {
  await go('/anim');
  const dir = join(root, 'crash');
  const r = await startRecorder('crash', { chunkMs: 60_000 }, dir);
  await Bun.sleep(3000);
  const [id] = recordings(dir);
  expect(existsSync(join(dir, id!, 'open.part'))).toBe(true);
  await r.stop(9);
  const r2 = await startRecorder('crash', { chunkMs: 60_000 }, dir);
  await r2.stop();
  const m = meta(dir, id!);
  expect(m.end_reason).toBe('interrupted');
  expect(m.ended_at).toBeGreaterThan(m.started_at);
  expect(existsSync(join(dir, id!, 'open.part'))).toBe(false);
  const p = probe(mp4Of(dir, id!));
  console.log(`[recorder e2e] after a kill: ${JSON.stringify(p)}, ${m.chunks} chunks`);
  expect(p.codec).toBe('h264');
  expect(p.frames).toBeGreaterThanOrEqual(3);
}, 60_000);

test.skipIf(skip)('a tab that redraws without pause is taken at the poll rate, not the page\'s', async () => {
  await go('/anim');
  const r = await startRecorder('adaptive', { maxFps: 10, pollFps: 1, saturatedMs: 1000 });
  await Bun.sleep(6000);
  await r.stop();
  const [id] = recordings(r.dir);
  const m = meta(r.dir, id!);
  // At most ~1 s at 10 fps, then 1 a second for ~5 s; the page draws at 20 a second (120).
  console.log(`[recorder e2e] adaptive: ${m.frames} frames in 6 s of a page drawing 20 a second`);
  expect(m.frames).toBeGreaterThanOrEqual(4);
  expect(m.frames).toBeLessThanOrEqual(25);
}, 30_000);
