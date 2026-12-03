// The guest's CAPTCHA click (captcha-solver.cjs) on a fake CDP session and a fake clock: which frames
// it acts on, when it clicks, where, along what path, and when it stops.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CAPTCHA_SOLVER_FILE, CAPTCHA_SOLVER_LOADED, BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD, captchaSolverInstallCmd, guestFiles } from '../image';

const { watch, path, readWidget, browserState } = require('./captcha-solver.cjs');

const CHALLENGE = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/0x4AAA/light/fbE/new/normal/auto/';
const FRAME_BOX = { x: 40, y: 250, w: 300, h: 65 };
const CHECKBOX = { x: 16, y: 20, w: 24, h: 24 };
const quad = (b: typeof FRAME_BOX) => [b.x, b.y, b.x + b.w, b.y, b.x + b.w, b.y + b.h, b.x, b.y + b.h];
// The frame has a 2 px border: the checkbox is placed from its content box.
const model = (b: typeof FRAME_BOX, border = 0) => ({ border: quad({ x: b.x - border, y: b.y - border, w: b.w + 2 * border, h: b.h + 2 * border }), content: quad(b), width: b.w + 2 * border, height: b.h + 2 * border });
let pages = 0;
const widgetDoc = (state: 'checkbox' | 'verifying' | 'success') => ({
  nodeType: 9, nodeName: '#document', children: [{ nodeType: 1, nodeName: 'HTML', children: [{ nodeType: 1, nodeName: 'BODY', children: [{
    nodeType: 1, nodeName: 'DIV', shadowRoots: [{ nodeType: 11, nodeName: '#document-fragment', children: [
      { nodeType: 1, nodeName: 'DIV', attributes: ['style', state === 'checkbox' ? '' : 'display: none'], children: [
        { nodeType: 1, nodeName: 'INPUT', backendNodeId: 77, attributes: ['type', 'checkbox'] },
        { nodeType: 3, nodeName: '#text', nodeValue: 'Verify you are human' }] },
      { nodeType: 1, nodeName: 'DIV', attributes: ['style', state === 'verifying' ? '' : 'display: none'], children: [{ nodeType: 3, nodeName: '#text', nodeValue: 'Verifying...' }] },
      { nodeType: 1, nodeName: 'DIV', attributes: ['style', state === 'success' ? '' : 'display: none'], children: [{ nodeType: 3, nodeName: '#text', nodeValue: 'Success!' }] },
    ] }] }] }] }],
});

type Sent = { method: string; params: any; session?: string; t: number };
/** A page with one frame. `state(clicks, t)` is what the widget shows; `url(t)` the frame's URL; `hit(sent)` the node
 *  under the pointer (5 is the widget's frame); `typing(t)` whether a key reached the page while the solver watched.
 *  `browser` and `clock` are shared by several fakes to stand for several widgets, tabs or popups of one browser; `log`
 *  collects every fake's CDP calls in order. */
function fake(o: { state: (clicks: number, t: number) => 'checkbox' | 'verifying' | 'success'; url?: (t: number) => string; pageIsFrame?: boolean;
  hit?: (sent: Sent[]) => number; typing?: (t: number) => boolean; page?: string; browser?: any; clock?: { t: number }; log?: Sent[] }) {
  const clock = o.clock ?? { t: 0 };
  let clicks = 0;
  const page = o.page ?? `PS${++pages}`;
  const sent: Sent[] = [];
  const send = async (method: string, params: any = {}, session?: string): Promise<any> => {
    const t = clock.t;
    sent.push({ method, params, session, t });
    o.log?.push({ method, params, session, t });
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'P', ...(o.pageIsFrame ? { parentId: 'X' } : {}) } } };
      case 'Target.getTargetInfo': return { targetInfo: { targetId: 'F', type: 'iframe', url: (o.url ?? (() => CHALLENGE))(t) } };
      case 'DOM.getDocument': return { root: widgetDoc(o.state(clicks, t)) };
      case 'DOM.getFrameOwner': return { backendNodeId: 5 };
      case 'DOM.getBoxModel': return { model: params.backendNodeId === 5 ? model(FRAME_BOX, 2) : model(CHECKBOX) };
      case 'DOM.getNodeForLocation': return { backendNodeId: (o.hit ?? (() => 5))(sent) };
      case 'Page.getLayoutMetrics': return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
      case 'Page.createIsolatedWorld': return { executionContextId: 9 };
      case 'Runtime.evaluate':
        if (params.expression === 'document.activeElement') return { result: { type: 'object', subtype: 'node', objectId: 'focused-input' } };
        if (params.expression === 'window.__ptKey === true') return { result: { type: 'boolean', value: (o.typing ?? (() => false))(t) } };
        return { result: { type: 'undefined' } };
      case 'Input.dispatchMouseEvent': if (params.type === 'mouseReleased') clicks++; return {};
      default: return {};
    }
  };
  const run = () => watch({ send, page, frame: 'FS', target: { targetId: 'F', type: 'iframe', url: '', parentFrameId: 'P' },
    sleep: async (ms: number) => { clock.t += ms; }, now: () => clock.t, browser: o.browser ?? browserState() });
  return { run, sent, input: () => sent.filter((s) => s.method === 'Input.dispatchMouseEvent'), presses: () => sent.filter((s) => s.params?.type === 'mousePressed') };
}

test('an interactive widget: after the wait for a pass without a click, one click on its checkbox, along a path, in the page', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox') });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  const ev = f.input();
  expect(new Set(ev.map((e) => e.session)).size).toBe(1);
  expect(ev[0].session).toMatch(/^PS\d+$/);
  const moves = ev.filter((e) => e.params.type === 'mouseMoved');
  const press = ev.find((e) => e.params.type === 'mousePressed')!, release = ev.find((e) => e.params.type === 'mouseReleased')!;
  expect(moves.length).toBeGreaterThanOrEqual(10);
  // The press lands on the checkbox: the frame's box in the page plus the checkbox's box in the frame.
  const cx = FRAME_BOX.x + CHECKBOX.x, cy = FRAME_BOX.y + CHECKBOX.y;
  for (const e of [press, release]) {
    expect(e.params.x).toBeGreaterThan(cx); expect(e.params.x).toBeLessThan(cx + CHECKBOX.w);
    expect(e.params.y).toBeGreaterThan(cy); expect(e.params.y).toBeLessThan(cy + CHECKBOX.h);
  }
  expect(press.params).toMatchObject({ button: 'left', buttons: 1, clickCount: 1 });
  // One whole pixel for the hit test, the press and the release; hit-tested as a real click is (pointer-events: none passed
  // through), twice a frame apart before the press and once before the release.
  expect(Number.isInteger(press.params.x) && Number.isInteger(press.params.y)).toBe(true);
  expect(release.params).toMatchObject({ x: press.params.x, y: press.params.y });
  const hits = f.sent.filter((s) => s.method === 'DOM.getNodeForLocation');
  expect(hits.map((h) => h.params)).toEqual(Array(3).fill({ x: press.params.x, y: press.params.y, includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }));
  const pressAt = f.sent.indexOf(press), releaseAt = f.sent.indexOf(release);
  expect(hits.filter((h) => f.sent.indexOf(h) < pressAt)).toHaveLength(2);
  expect(hits[1].t - hits[0].t).toBeGreaterThanOrEqual(16);
  expect(f.sent.indexOf(hits[2])).toBeGreaterThan(pressAt);
  expect(f.sent.indexOf(hits[2])).toBeLessThan(releaseAt);
  expect(release.params).toMatchObject({ button: 'left', buttons: 0, clickCount: 1 });
  // It came from elsewhere, ended where it presses, pressed after a rest, and held the button.
  expect(Math.hypot(moves[0].params.x - press.params.x, moves[0].params.y - press.params.y)).toBeGreaterThan(50);
  expect(moves.at(-1)!.params).toMatchObject({ x: press.params.x, y: press.params.y });
  expect(press.t - moves.at(-1)!.t).toBeGreaterThanOrEqual(90);
  expect(release.t - press.t).toBeGreaterThanOrEqual(60);
  expect(press.t).toBeGreaterThanOrEqual(3000);
});

test('another site\'s frame laid over the checkbox gets no press, whether it is there from the start or appears during the approach', async () => {
  const still = fake({ state: () => 'checkbox', hit: () => 99 });
  expect(await still.run()).toEqual({ clicks: 0, why: 'covered' });
  expect(still.presses()).toEqual([]);
  // The page shows the overlay once the mouse starts toward the widget: the check at the press sees it.
  const late = fake({ state: () => 'checkbox', hit: (sent) => (sent.some((s) => s.params?.type === 'mouseMoved') ? 99 : 5) });
  expect(await late.run()).toEqual({ clicks: 0, why: 'covered' });
  expect(late.input().some((e) => e.params.type === 'mouseMoved')).toBe(true);
  expect(late.presses()).toEqual([]);
});

test('covered between the press and the release: the release still goes (the pressed frame holds the mouse), and no more tries', async () => {
  const f = fake({ state: () => 'checkbox', hit: (sent) => (sent.some((s) => s.params?.type === 'mousePressed') ? 99 : 5) });
  expect(await f.run()).toEqual({ clicks: 1, why: 'covered' });
  expect(f.input().filter((e) => e.params.type !== 'mouseMoved').map((e) => e.params.type)).toEqual(['mousePressed', 'mouseReleased']);
});

/** At most `max` presses in any 60 s of the shared clock. */
const perMinute = (presses: Sent[]) => Math.max(0, ...presses.map((p) => presses.filter((q) => q.t >= p.t && q.t - p.t < 60_000).length));

test('the browser gets at most three clicks a minute and ten an hour, across every tab and popup', async () => {
  const browser = browserState(), clock = { t: 0 }, log: Sent[] = [];
  // Twenty tabs, one after the other, each with a widget that keeps asking.
  for (let i = 0; i < 20; i++) await fake({ state: () => 'checkbox', browser, clock, log }).run();
  const presses = log.filter((s) => s.params?.type === 'mousePressed');
  expect(perMinute(presses)).toBeLessThanOrEqual(3);
  const hour = presses.filter((p) => p.t < 3_600_000);
  expect(hour.length).toBeLessThanOrEqual(10);
  expect(hour.length).toBeGreaterThan(3);
});

test('six widgets at once: the slot is taken before the mouse moves, so three presses, and one widget drives the mouse at a time', async () => {
  const browser = browserState(), clock = { t: 0 }, log: Sent[] = [];
  await Promise.all(Array.from({ length: 6 }, () => fake({ state: () => 'checkbox', browser, clock, log }).run()));
  const input = log.filter((s) => s.method === 'Input.dispatchMouseEvent');
  const presses = input.filter((s) => s.params.type === 'mousePressed');
  expect(perMinute(presses)).toBeLessThanOrEqual(3);
  // From each try's first move to its release, every mouse event is that tab's own.
  for (let k = 0; k < input.length; k++) {
    if (input[k].params.type !== 'mouseReleased') continue;
    let a = k; while (a > 0 && input[a - 1].session === input[k].session && input[a - 1].params.type === 'mouseMoved' || (a > 0 && input[a - 1].params.type === 'mousePressed' && input[a - 1].session === input[k].session)) a--;
    const run = input.slice(a, k + 1);
    expect(new Set(run.map((e) => e.session)).size).toBe(1);
    expect(run.filter((e) => e.params.type === 'mouseMoved').length).toBeGreaterThanOrEqual(10);
  }
});

test('a key reaching the page during a try calls it off before the press; listeners only around a try; the focus goes back after the click', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), typing: (t) => t < 12_000 });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  expect(f.presses()[0].t).toBeGreaterThanOrEqual(12_000);
  const release = f.sent.findIndex((s) => s.params?.type === 'mouseReleased');
  const refocus = f.sent.findIndex((s) => s.method === 'Runtime.callFunctionOn');
  expect(refocus).toBeGreaterThan(release);
  expect(f.sent[refocus].params).toMatchObject({ objectId: 'focused-input' });
  expect(f.sent[refocus].params.functionDeclaration).toContain('focus');
  // Every evaluate is in the isolated world the solver made, never the page's own.
  const evals = f.sent.filter((s) => s.method === 'Runtime.evaluate');
  expect(evals.every((s) => s.params.contextId === 9)).toBe(true);
  // Each try adds the listeners and removes them; none are left between tries, or after the click.
  const kinds = evals.map((s) => (s.params.expression.includes('addEventListener') ? 'on' : s.params.expression.includes('removeEventListener') ? 'off' : 'x'))
    .filter((k) => k !== 'x');
  expect(kinds.length).toBeGreaterThanOrEqual(4);
  expect(kinds.join(' ')).toMatch(/^(on off ?)+$/);
});

test('a frame attached before its first navigation (no URL yet) is followed until it is the challenge', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), url: (t) => (t < 2500 ? '' : CHALLENGE) });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
});

test('a widget that passes on its own is never clicked', async () => {
  const f = fake({ state: (_, t) => (t < 5000 ? 'verifying' : 'success') });
  expect(await f.run()).toEqual({ clicks: 0, why: 'passed' });
  expect(f.input()).toEqual([]);
});

test('any other frame: no DOM read and no input', async () => {
  const f = fake({ state: () => 'checkbox', url: () => 'https://ads.example/frame.html' });
  expect(await f.run()).toEqual({ clicks: 0, why: 'not a challenge frame' });
  expect(f.sent.filter((s) => /^(DOM|Input)\./.test(s.method))).toEqual([]);
});

test('a frame inside another site\'s frame (attached through a frame\'s session, not a page\'s) is left alone', async () => {
  const f = fake({ state: () => 'checkbox', pageIsFrame: true });
  expect(await f.run()).toEqual({ clicks: 0, why: 'not in a page' });
  expect(f.input()).toEqual([]);
});

test('a widget that keeps asking: three clicks, eight seconds apart at least, then it gives up', async () => {
  const f = fake({ state: () => 'checkbox' });
  expect(await f.run()).toEqual({ clicks: 3, why: 'gave up' });
  const presses = f.input().filter((e) => e.params.type === 'mousePressed').map((e) => e.t);
  expect(presses.length).toBe(3);
  for (let i = 1; i < presses.length; i++) expect(presses[i] - presses[i - 1]).toBeGreaterThanOrEqual(8000);
});

test('path: ends on the target, bows away from the straight line, and takes a Fitts-like time', () => {
  for (let s = 1; s <= 20; s++) {
    let x = s; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
    const p = path({ x: 900, y: 600 }, { x: 70, y: 280 }, 24, rnd);
    expect(p.at(-1)).toMatchObject({ x: 70, y: 280 });
    const ms = p.reduce((a: number, b: { dt: number }) => a + b.dt, 0);
    expect(ms).toBeGreaterThan(300); expect(ms).toBeLessThan(1300);
    expect(p.length).toBeGreaterThanOrEqual(10);
  }
});

test('readWidget: the checkbox through the closed shadow root, and only the visible text', () => {
  expect(readWidget(widgetDoc('checkbox'))).toMatchObject({ checkbox: { backendNodeId: 77 }, text: 'Verify you are human' });
  expect(readWidget(widgetDoc('success'))).toEqual({ checkbox: null, text: 'Success!' });
});

test('the solver is not in the template (the create writes it), and the proxy loads it from where the create writes it', () => {
  for (const b of [BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD]) expect(Object.keys(guestFiles(b.entrypoint))).not.toContain('captcha-solver.cjs');
  expect(readFileSync(join(import.meta.dir, 'cdp-proxy.cjs'), 'utf8')).toContain(`'${CAPTCHA_SOLVER_FILE}'`);
});

// The create proves the solver runs (service.ts installSolver): the proxy finds the file the create wrote within a
// second, loads it and logs the line the create waits for; a file that does not load is logged as such, never as loaded.
test('the CDP proxy loads the solver once the create writes it, and logs the line the create waits for only when it loaded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-solver-proxy-'));
  try {
    for (const [src, want, never] of [[readFileSync(join(import.meta.dir, 'captcha-solver.cjs'), 'utf8'), CAPTCHA_SOLVER_LOADED, 'does not load'], ['module.exports = {', 'the CAPTCHA solver does not load', CAPTCHA_SOLVER_LOADED]]) {
      const file = join(dir, `solver-${never.length}.cjs`);
      const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
        env: { ...process.env, PT_PROXY_PORT: String(45000 + Math.floor(Math.random() * 2000)), PT_CHROMIUM_PORT: '1', PT_PROXY_HOST: '127.0.0.1',
          PT_CAPTCHA_SOLVER_FILE: file, PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: join(dir, 'no-fp') },
        stdout: 'pipe', stderr: 'ignore',
      });
      let out = '';
      (async () => { for await (const c of p.stdout) out += new TextDecoder().decode(c); })();
      await Bun.sleep(1500);
      expect(out).not.toContain('CAPTCHA solver');
      writeFileSync(file, src);
      for (let i = 0; i < 30 && !out.includes(want); i++) await Bun.sleep(100);
      p.kill(9);
      expect(out).toContain(want);
      expect(out).not.toContain(never);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the create\'s proof waits for the loaded line and the proxy\'s attached session, and sends the proxy no signal', () => {
  const cmd = captchaSolverInstallCmd(10)[2];
  expect(cmd).toContain(`grep -aq '${CAPTCHA_SOLVER_LOADED}'`);
  expect(cmd).toContain("grep -aq 'injector attached'");
  expect(cmd).not.toContain('kill');
  expect(cmd).toContain('[ $i -gt 100 ] && exit 4');
});
