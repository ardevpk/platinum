// The control plane's side of a live link and the handoff lock (liveRelay.ts), on fake sockets:
// what a view and a control link's commands become, what an agent's become while a handoff is
// active, the page's own Platinum.* calls, and the guest's events on their way to a link.

import { beforeEach, expect, test } from 'bun:test';
import { _test, cdpMessage, screenPathLike, screenRefusal, tagCdpSocket } from './liveRelay';
import { RFB_VERSION } from './rfbScope';
import type { HandoffRecord, LiveClaims } from './live';

type Sent = { toGuest: string[]; toClient: string[]; closed?: [number, string] };
function socket(port = 3000, sbx = 'sbx_A') {
  const s: Sent = { toGuest: [], toClient: [] };
  const data: any = {
    kind: 'sandbox-proxy', sbxId: sbx, previewPort: port, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m: string) => s.toGuest.push(m) },
  };
  const ws: any = {
    data, readyState: 1,
    send: (m: string) => { s.toClient.push(m); return m.length; },
    close: (code: number, reason: string) => { s.closed = [code, reason]; ws.readyState = 3; },
    getBufferedAmount: () => 0,
  };
  return { ws, s };
}
const link = (over: Partial<LiveClaims> = {}): LiveClaims => ({
  s: 'sbx_A', b: 'brw_A', o: 'org_a', m: 'view', k: 'lvl_A', g: 0, x: Math.floor(Date.now() / 1000) + 600, ...over,
});
const handoff = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: 'hnd_A', browser_id: 'brw_A', org_id: 'org_a', sandbox_id: 'sbx_A', status: 'active', block: 'input',
  instructions: 'Solve the CAPTCHA', link_id: 'lvl_H', started_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 600_000).toISOString(), ended_at: null, note: null, ...over,
});
const msg = (m: object) => JSON.stringify(m);
/** A live link's client once the relay's own target discovery is answered, as Chromium answers it. */
function openLive(ws: any, s: Sent) {
  const client = ws.data.wrapClient(ws);
  const d = s.toGuest.findIndex((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  if (d >= 0) { const id = JSON.parse(s.toGuest[d]!).id; s.toGuest.splice(d, 1); client.send(msg({ id, result: {} })); }
  return client;
}

beforeEach(() => { _test.reset(); _test.setPolling(false); });

test('a view link: the screencast goes on, input and script are answered here and never reach the browser', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  // The guest's attach announcement, through the link's client, records the session.
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  expect(cdpMessage(ws, msg({ id: 1, method: 'Page.startScreencast', params: { format: 'jpeg' }, sessionId: 'S' }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 1, y: 1 }, sessionId: 'S' }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 3, method: 'Runtime.evaluate', params: { expression: 'document.cookie' }, sessionId: 'S' }))).toBe(true);
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toEqual(['Page.startScreencast']);
  const answers = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id);
  expect(answers.map((a) => [a.id, a.error?.message])).toEqual([
    [2, 'Input.dispatchMouseEvent is refused: this live link is view only'],
    [3, 'Runtime.evaluate with these parameters is refused: this live link is view only'],
  ]);
});

test('a control link sends input; a binary frame is read as the text it carries', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  openLive(ws, s).send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, Buffer.from(msg({ id: 1, method: 'Input.insertText', params: { text: 'hi' }, sessionId: 'S' })));
  cdpMessage(ws, msg({ id: 2, method: 'Storage.getCookies', params: {} }));
  expect(s.toGuest).toEqual([msg({ id: 1, method: 'Input.insertText', params: { text: 'hi' }, sessionId: 'S' })]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('Storage.getCookies is refused');
});

test('an agent on the CDP port: untouched without a handoff; while one is active it loses input, keeps reads', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
  _test.gates.set('sbx_A', handoff());
  expect(cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'x' } }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 3, method: 'Runtime.evaluate', params: { expression: '1' } }))).toBe(true);
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([3]);
  expect(JSON.parse(s.toClient[0]!).error.message).toContain('a person has control of this browser (handoff hnd_A)');
  // Past its timeout (before any poll has ended it), the gate no longer holds.
  _test.gates.set('sbx_A', handoff({ expires_at: new Date(Date.now() - 1000).toISOString() }));
  expect(cdpMessage(ws, msg({ id: 4, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
  // Another sandbox's handoff is not this one's; another port is no CDP port.
  _test.gates.set('sbx_B', handoff({ sandbox_id: 'sbx_B' }));
  expect(cdpMessage(ws, msg({ id: 5, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
  const other = socket(8080);
  await tagCdpSocket(other.ws.data);
  _test.gates.set('sbx_A', handoff());
  expect(cdpMessage(other.ws, msg({ id: 6, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
});

test('a live link is never held by the handoff: it is the person', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', h: 'hnd_A' }));
  _test.gates.set('sbx_A', handoff());
  openLive(ws, s).send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  expect(s.toGuest.length).toBe(1);
});

test('the page asks for its link and handoff; a view link cannot end a handoff', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  openLive(ws, s);
  _test.gates.set('sbx_A', handoff());
  cdpMessage(ws, msg({ id: 7, method: 'Platinum.getLiveInfo' }));
  const info = JSON.parse(s.toClient[0]!);
  expect(info.id).toBe(7);
  expect(info.result).toMatchObject({ mode: 'view', link_id: 'lvl_A', browser_id: 'brw_A', own_handoff: false,
    handoff: { id: 'hnd_A', block: 'input', instructions: 'Solve the CAPTCHA' } });
  cdpMessage(ws, msg({ id: 8, method: 'Platinum.completeHandoff', params: { result: 'done' } }));
  expect(JSON.parse(s.toClient[1]!).error.message).toContain('needs a handoff\'s live link');
  cdpMessage(ws, msg({ id: 9, method: 'Platinum.somethingElse' }));
  expect(JSON.parse(s.toClient[2]!).error.code).toBe(-32601);
  expect(s.toGuest).toEqual([]);
});

test('a handoff that ends tells every link of the browser, and closes the handoff\'s own', async () => {
  const own = socket(), viewer = socket();
  await tagCdpSocket(own.ws.data, link({ m: 'control', k: 'lvl_H', h: 'hnd_A' }));
  await tagCdpSocket(viewer.ws.data, link());
  openLive(own.ws, own.s);
  openLive(viewer.ws, viewer.s);
  _test.started(handoff());
  expect(JSON.parse(viewer.s.toClient[0]!).method).toBe('Platinum.handoffStarted');
  _test.ended(handoff({ status: 'done', ended_at: new Date().toISOString(), note: 'logged in' }));
  expect(JSON.parse(viewer.s.toClient[1]!)).toEqual({ method: 'Platinum.handoffEnded', params: { id: 'hnd_A', status: 'done', note: 'logged in' } });
  expect(viewer.s.closed).toBeUndefined();
  expect(own.s.closed).toEqual([1000, 'handoff done']);
  expect(_test.gates.has('sbx_A')).toBe(false);
});

test('a revoked link closes at once on this process', async () => {
  const a = socket(), b = socket();
  await tagCdpSocket(a.ws.data, link({ k: 'lvl_1' }));
  await tagCdpSocket(b.ws.data, link({ k: 'lvl_2' }));
  openLive(a.ws, a.s); openLive(b.ws, b.s);
  _test.revoked('sbx_A', 'lvl_1');
  expect(a.s.closed).toEqual([1008, 'live link revoked']);
  expect(b.s.closed).toBeUndefined();
});

test('the guest\'s events reach a link through the filter: tunnelled messages are dropped, counted as sent', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = openLive(ws, s);
  expect(client.send(msg({ method: 'Target.receivedMessageFromTarget', params: { message: '{}' } }))).toBe(1);
  expect(client.send(msg({ method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 1 }, sessionId: 'S' }))).toBeGreaterThan(1);
  expect(s.toClient.map((m) => JSON.parse(m).method)).toEqual(['Page.screencastFrame']);
});

test('an agent\'s message the gate cannot read is refused while a handoff is active, not forwarded unread', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  _test.gates.set('sbx_A', handoff());
  // The review's gateprobe.ts texts: Chromium reads `\v`, JSON.parse does not.
  const typed = '{"id":902,"method":"Input.insertText","sessionId":"S","params":{"text":"typed-during-handoff\\v"}}';
  const nav = '{"id":903,"method":"Page.navigate","sessionId":"S","params":{"url":"data:text/html,x","z":"\\v"}}';
  expect(cdpMessage(ws, typed)).toBe(true);
  expect(cdpMessage(ws, Buffer.from(nav))).toBe(true);
  expect(s.toGuest).toEqual([]);
  expect(s.toClient.map((m) => JSON.parse(m).error.code)).toEqual([-32700, -32700]);
});

test('an agent\'s events while a handoff is active: Network and Fetch lose bodies, headers and cookies; tunnelled messages go', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const post = msg({ method: 'Network.requestWillBeSent', sessionId: 'S', params: { requestId: '9.1',
    request: { url: 'https://a.example/login', method: 'POST', headers: { Cookie: 'sid=1' }, postData: 'otp=482913', hasPostData: true } } });
  // No handoff: as Chromium sent it.
  client.send(post);
  expect(s.toClient[0]).toBe(post);
  _test.gates.set('sbx_A', handoff());
  client.send(post);
  expect(s.toClient[1]).not.toContain('482913');
  expect(s.toClient[1]).not.toContain('sid=1');
  expect(JSON.parse(s.toClient[1]!).params.requestId).toBe('9.1');
  expect(client.send(msg({ method: 'Target.receivedMessageFromTarget', params: { sessionId: 'N', message: post } }))).toBe(1);
  expect(s.toClient.length).toBe(2);
  const frame = msg({ method: 'Page.frameNavigated', params: { frame: { id: 'F', url: 'https://a.example/' } } });
  client.send(frame);
  expect(s.toClient[2]).toBe(frame);
  // Another sandbox's handoff is not this one's.
  _test.gates.delete('sbx_A');
  _test.gates.set('sbx_B', handoff({ sandbox_id: 'sbx_B' }));
  client.send(post);
  expect(s.toClient[3]).toBe(post);
});

test('a control link with no handoff binding (the dashboard\'s viewer) is not held either: only the agent\'s CDP URL is', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', k: 'lvl_dash' }));
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  openLive(ws, s).send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'operator' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toEqual(['Input.insertText']);
});

test('a live link judges a session as its target is now: a tab that moves to chrome://newtab takes no more input', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'http://localhost:3001/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'a' }, sessionId: 'S' }));
  // The viewer discovers targets, so Chromium tells it of the move.
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'chrome://newtab/' } } }));
  cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'b' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('chrome://newtab/, which is not a web page');
});

test('a live link discovers targets itself: its own setDiscoverTargets goes first, the client waits, and sees discovery only once it asks', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = ws.data.wrapClient(ws);
  const own = JSON.parse(s.toGuest[0]!);
  expect(own).toMatchObject({ method: 'Target.setDiscoverTargets', params: { discover: true } });
  expect(own.id).toBeLessThan(0);
  // The client's first command waits for that answer.
  cdpMessage(ws, msg({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'T', flatten: true } }));
  expect(s.toGuest.length).toBe(1);
  // What discovery reports is the relay's, not the client's, and so is the answer.
  const tab = { targetId: 'T', type: 'page', title: 'a', url: 'https://a.example/', attached: false, canAccessOpener: false };
  expect(client.send(msg({ method: 'Target.targetCreated', params: { targetInfo: tab } }))).toBe(1);
  expect(client.send(msg({ id: own.id, result: {} }))).toBe(1);
  expect(s.toClient).toEqual([]);
  expect(s.toGuest.slice(1).map((m) => JSON.parse(m).id)).toEqual([1]);
  // The client turns discovery on: answered here, every known target reported first, nothing sent on.
  cdpMessage(ws, msg({ id: 2, method: 'Target.setDiscoverTargets', params: { discover: true } }));
  expect(s.toClient.map((m) => JSON.parse(m))).toEqual([{ method: 'Target.targetCreated', params: { targetInfo: tab } }, { id: 2, result: {} }]);
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { ...tab, title: 'b' } } }));
  expect(JSON.parse(s.toClient.at(-1)!).method).toBe('Target.targetInfoChanged');
  // And off: the relay's discovery stays on, the client hears no more of it.
  cdpMessage(ws, msg({ id: 3, method: 'Target.setDiscoverTargets', params: { discover: false } }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 3, result: {} });
  const before = s.toClient.length;
  expect(client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { ...tab, title: 'c' } } }))).toBe(1);
  expect(s.toClient.length).toBe(before);
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toEqual(['Target.setDiscoverTargets', 'Target.attachToTarget']);
});

test('the review\'s liveprobe, no client discovery: a tab moved to chrome://newtab by the page takes no screenshot and no input', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/back' } } }));
  expect(cdpMessage(ws, msg({ id: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 9, y: 9, button: 'left', clickCount: 1 }, sessionId: 'S' }))).toBe(true);
  // The page's own back link: Chromium tells the relay's discovery, the client never asked.
  expect(client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'chrome://newtab/' } } }))).toBe(1);
  cdpMessage(ws, msg({ id: 2, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 3, method: 'Input.insertText', params: { text: 'file:///etc/hostname' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1]);
  const errors = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.error);
  expect(errors.map((m) => m.id)).toEqual([2, 3]);
  expect(errors.every((m) => m.error.message.includes('chrome://newtab/, which is not a web page'))).toBe(true);
});

test('a live link whose discovery is refused, or never answered, closes', async () => {
  const refusedLink = socket();
  await tagCdpSocket(refusedLink.ws.data, link());
  const c = refusedLink.ws.data.wrapClient(refusedLink.ws);
  c.send(msg({ id: JSON.parse(refusedLink.s.toGuest[0]!).id, error: { code: -32000, message: 'no' } }));
  expect(refusedLink.s.closed).toEqual([1011, 'live link: the browser refused target discovery']);
  _test.setDiscoveryStartMs(30);
  const silent = socket();
  await tagCdpSocket(silent.ws.data, link());
  silent.ws.data.wrapClient(silent.ws);
  cdpMessage(silent.ws, msg({ id: 1, method: 'Target.getTargets', params: {} }));
  await Bun.sleep(80);
  expect(silent.s.closed).toEqual([1011, 'live link: the browser did not start target discovery']);
  expect(silent.s.toGuest.length).toBe(1);
});

test('block "all": the agent\'s screencast frames are dropped and acked by the relay; console, bindings and dialogs go; page state stays', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const frame = (n: number) => msg({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'AAAA', metadata: {}, sessionId: n } });
  _test.gates.set('sbx_A', handoff({ block: 'input' }));
  client.send(frame(1));
  expect(JSON.parse(s.toClient.at(-1)!).method).toBe('Page.screencastFrame');
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  const n = s.toClient.length;
  expect(client.send(frame(2))).toBe(1);
  const ack = JSON.parse(s.toGuest.at(-1)!);
  expect(ack).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 2 }, sessionId: 'S' });
  expect(ack.id).toBeLessThan(0);
  for (const e of [
    { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: 'typed: 482913' }] } },
    { method: 'Runtime.bindingCalled', params: { name: 'agentHook', payload: '482913' } },
    { method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: '482913' } } },
    { method: 'Log.entryAdded', params: { entry: { text: '482913' } } },
    { method: 'Page.javascriptDialogOpening', params: { message: 'code 482913?' } },
    { method: 'DOM.characterDataModified', params: { nodeId: 1, characterData: '482913' } },
    { method: 'Accessibility.nodesUpdated', params: { nodes: [{ name: { value: '482913' } }] } },
    { method: 'DOMStorage.domStorageItemAdded', params: { key: 'k', newValue: '482913' } },
  ]) expect(client.send(msg({ ...e, sessionId: 'S' }))).toBe(1);
  expect(s.toClient.length).toBe(n);
  for (const e of [
    { method: 'Page.frameNavigated', params: { frame: { id: 'F', url: 'https://a.example/' } } },
    { method: 'Runtime.executionContextCreated', params: { context: { id: 3, origin: 'https://a.example' } } },
    { method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } },
  ]) client.send(msg(e));
  client.send(msg({ method: 'Network.requestWillBeSent', params: { requestId: '1', request: { url: 'https://a.example/', method: 'POST', headers: {}, postData: 'c=482913' } } }));
  expect(s.toClient.length).toBe(n + 4);
  expect(s.toClient.slice(n).join('')).not.toContain('482913');
  // The answer to the relay's ack is the relay's, during the handoff and after it.
  expect(client.send(msg({ id: ack.id, result: {}, sessionId: 'S' }))).toBe(1);
  client.send(frame(3));
  const ack2 = JSON.parse(s.toGuest.at(-1)!);
  _test.gates.delete('sbx_A');
  expect(client.send(msg({ id: ack2.id, result: {}, sessionId: 'S' }))).toBe(1);
  client.send(frame(4));
  expect(JSON.parse(s.toClient.at(-1)!).params.sessionId).toBe(4);
});

test('the review\'s liveprobe4: an escaped Target.setDiscoverTargets is the relay\'s to answer; the relay\'s discovery stays on', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/back' } } }));
  const off = [
    '{"id":901,"method":"Target.setDiscoverTarget\\u0073","params":{"discover":false}}',
    '{"id":902,"\\u006dethod":"Target.setDiscoverTargets","params":{"discover":false}}',
    '{"id":903,"method":"Target\\u002esetDiscoverTargets","\\u0070arams":{"\\u0064iscover":false}}',
  ];
  for (const t of off) cdpMessage(ws, t);
  expect(s.toClient.slice(-3).map((m) => JSON.parse(m))).toEqual([{ id: 901, result: {} }, { id: 902, result: {} }, { id: 903, result: {} }]);
  // Nothing reached the guest: no spelling of setDiscoverTargets is forwarded, so Chromium keeps reporting.
  expect(s.toGuest).toEqual([]);
  // With a session (escaped key), it is the scope's, which refuses it.
  cdpMessage(ws, '{"id":904,"method":"Target.setDiscoverTargets","\\u0073essionId":"S","params":{"discover":false}}');
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('Target.setDiscoverTargets is refused');
  expect(s.toGuest).toEqual([]);
  // The page moves the tab; the relay's discovery tells it (an escaped event method is the same event).
  client.send('{"method":"Target.target\\u0049nfoChanged","params":{"targetInfo":{"targetId":"T","type":"page","url":"chrome://newtab/"}}}');
  cdpMessage(ws, msg({ id: 905, method: 'Input.insertText', params: { text: 'file:///etc/os-release' }, sessionId: 'S' }));
  expect(s.toGuest).toEqual([]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('chrome://newtab/, which is not a web page');
});

test('escaped spellings of the relay\'s own decisions: Platinum calls, its answers and discovery are judged on the parsed message', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = ws.data.wrapClient(ws);
  const own = JSON.parse(s.toGuest[0]!).id as number;
  // The page's own call, escaped, before discovery is even answered: answered here.
  cdpMessage(ws, '{"id":7,"method":"Platinum\\u002egetLiveInfo"}');
  expect(JSON.parse(s.toClient[0]!)).toMatchObject({ id: 7, result: { mode: 'view' } });
  cdpMessage(ws, '{"id":8,"\\u006dethod":"Platinum.completeHandoff","params":{"result":"done"}}');
  expect(JSON.parse(s.toClient[1]!).error.message).toContain('needs a handoff\'s live link');
  // The guest's answer to the relay's own discovery, spelled with an escaped key: still the relay's.
  expect(client.send(`{"\\u0069d":${own},"result":{}}`)).toBe(1);
  expect(s.toClient.length).toBe(2);
  cdpMessage(ws, msg({ id: 9, method: 'Target.getTargets', params: {} }));
  expect(JSON.parse(s.toGuest.at(-1)!).id).toBe(9);
  // An agent's escaped command during a handoff, and an escaped frame under block "all".
  const agent = socket();
  _test.markFresh();
  await tagCdpSocket(agent.ws.data);
  const ac = agent.ws.data.wrapClient(agent.ws);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  cdpMessage(agent.ws, '{"id":1,"method":"Input.insert\\u0054ext","params":{"text":"x"},"sessionId":"S"}');
  expect(agent.s.toGuest).toEqual([]);
  expect(ac.send('{"method":"Page.screencast\\u0046rame","sessionId":"S","params":{"data":"AA","metadata":{},"sessionId":4}}')).toBe(1);
  expect(JSON.parse(agent.s.toGuest.at(-1)!)).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 4 } });
  expect(ac.send('{"method":"Runtime.console\\u0041PICalled","params":{"args":[]}}')).toBe(1);
  expect(agent.s.toClient.filter((m) => !JSON.parse(m).error)).toEqual([]);
});

test('block "all": an answer to a command sent before the handoff is withheld; one sent during it passes, URLs and titles stripped', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  // Sent before the handoff: no gate, the gateway forwards it as it is.
  expect(cdpMessage(ws, msg({ id: 40, method: 'Runtime.evaluate', params: { expression: 'waitForCode()', awaitPromise: true, returnByValue: true }, sessionId: 'S' }))).toBe(false);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  cdpMessage(ws, msg({ id: 41, method: 'Target.getTargets', params: {} }));
  // Sent on under an id of the relay's own, so its answer is told from any earlier one.
  const relayId = JSON.parse(s.toGuest.at(-1)!).id;
  expect(relayId).toBeLessThan(0);
  client.send(msg({ id: 40, sessionId: 'S', result: { result: { type: 'string', value: '482913' } } }));
  const late = JSON.parse(s.toClient.at(-1)!);
  expect(late).toEqual({ id: 40, sessionId: 'S', error: { code: -32000, message: 'the answer is withheld: a person has control of this browser (handoff hnd_A); send the command again once it ends' } });
  client.send(msg({ id: relayId, result: { targetInfos: [{ targetId: 'T', type: 'page', title: 'Code 482913', url: 'https://a.example/cb?code=482913' }] } }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 41, result: { targetInfos: [{ targetId: 'T', type: 'page', title: '', url: 'https://a.example/cb' }] } });
  // Under block "input" answers pass as they are.
  _test.gates.set('sbx_A', handoff({ id: 'hnd_B', block: 'input' }));
  client.send(msg({ id: 42, sessionId: 'S', result: { result: { value: '482913' } } }));
  expect(JSON.parse(s.toClient.at(-1)!).result.result.value).toBe('482913');
});


test('block "all": an id reused during the handoff does not let the earlier command\'s answer through', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  // Before the handoff: id 7 on session S waits for the code to be typed.
  expect(cdpMessage(ws, msg({ id: 7, method: 'Runtime.evaluate', params: { expression: 'waitForCode()', awaitPromise: true }, sessionId: 'S' }))).toBe(false);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  // During it, an allowed command with the same id on the same session.
  cdpMessage(ws, msg({ id: 7, method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' }));
  const sent = JSON.parse(s.toGuest.at(-1)!);
  expect(sent).toMatchObject({ method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' });
  expect(sent.id).toBeLessThan(0);
  // Chromium answers the evaluate (id 7) with what the person typed: withheld.
  client.send(msg({ id: 7, sessionId: 'S', result: { result: { type: 'string', value: '482913' } } }));
  expect(s.toClient.join('')).not.toContain('482913');
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('the answer is withheld');
  // And the release's answer comes back under the agent's id 7.
  client.send(msg({ id: sent.id, sessionId: 'S', result: {} }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 7, sessionId: 'S', result: {} });
  // A relay id answered after the handoff ends is mapped back too.
  cdpMessage(ws, msg({ id: 8, method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' }));
  const late = JSON.parse(s.toGuest.at(-1)!).id;
  _test.gates.delete('sbx_A');
  client.send(msg({ id: late, sessionId: 'S', result: {} }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 8, sessionId: 'S', result: {} });
});

// ── the display stream (rfbScope.ts) ────────────────────────────────────────

/** A display stream's socket: what reaches the guest and the viewer, as bytes. */
function screenSocket(sbx = 'sbx_A') {
  const s = { toGuest: [] as Uint8Array[], toClient: [] as (string | Uint8Array)[], closed: undefined as [number, string] | undefined };
  const data: any = {
    kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m: Uint8Array) => s.toGuest.push(m) },
  };
  const ws: any = {
    data, readyState: 1,
    send: (m: string | Uint8Array) => { s.toClient.push(m); return m.length; },
    close: (code: number, reason: string) => { s.closed = [code, reason]; ws.readyState = 3; },
    getBufferedAmount: () => 0,
  };
  return { ws, s };
}
const B = (...x: number[]) => Uint8Array.from(x);
const V = new TextEncoder().encode(RFB_VERSION);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const serverInit = () => { const b = new Uint8Array(24 + 7); const v = new DataView(b.buffer); v.setUint16(0, 1920); v.setUint16(2, 1080);
  b.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8], 4); v.setUint32(20, 7); b.set(new TextEncoder().encode('browser'), 24); return b; };
const key = (k: number, down = true) => { const b = new Uint8Array(8); b[0] = 4; b[1] = down ? 1 : 0; new DataView(b.buffer).setUint32(4, k); return b; };
const ptr = (mask: number, x: number, y: number) => { const b = new Uint8Array(6); const v = new DataView(b.buffer); b[0] = 5; b[1] = mask; v.setUint16(2, x); v.setUint16(4, y); return b; };
/** A display stream through its handshake, as noVNC and Xvnc make it. */
async function openScreen(mode: 'view' | 'control', over: Partial<LiveClaims> = {}) {
  const { ws, s } = screenSocket();
  await tagCdpSocket(ws.data, link({ m: mode, ...over }), { screen: true });
  const guest = ws.data.wrapClient(ws);
  guest.send(V);
  cdpMessage(ws, V);
  guest.send(B(1, 1));
  cdpMessage(ws, B(1));
  guest.send(B(0, 0, 0, 0));
  cdpMessage(ws, B(0));
  guest.send(serverInit());
  s.toGuest.length = 0; s.toClient.length = 0;
  return { ws, s, guest };
}

test('a display stream: RFB both ways through the filter, the client\'s shared flag forced, never a CDP message', async () => {
  const { ws, s } = screenSocket();
  await tagCdpSocket(ws.data, link({ m: 'view' }), { screen: true });
  const guest = ws.data.wrapClient(ws);
  expect(guest.send(V)).toBe(V.length);
  expect(cdpMessage(ws, V)).toBe(true);
  guest.send(B(2, 2, 1));
  expect(s.toClient.slice(-1)).toEqual([B(1, 1)]);
  cdpMessage(ws, B(1));
  guest.send(B(0, 0, 0, 0));
  cdpMessage(ws, B(0));
  expect(s.toGuest).toEqual([V, B(1), B(1)]);
  expect(s.toClient.every((m) => typeof m !== 'string')).toBe(true);
  expect(_test.sockets.has(ws)).toBe(true);
});

test('a view stream drops the viewer\'s keys, pointer and clipboard; a control stream sends keys and presses on the page only', async () => {
  const view = await openScreen('view');
  cdpMessage(view.ws, cat(key(0x61), key(0x61, false), ptr(1, 600, 600), ptr(0, 600, 600)));
  const cut = cat(B(6, 0, 0, 0, 0, 0, 0, 4), new TextEncoder().encode('pass'));
  cdpMessage(view.ws, cut);
  expect(view.s.toGuest).toEqual([]);
  expect(view.s.closed).toBeUndefined();

  const control = await openScreen('control');
  // The guest reports the page's rectangle: taken here, never shown to the viewer.
  expect(control.guest.send('{"pt":"page","x":0,"y":143,"w":1920,"h":937}')).toBe(1);
  expect(control.s.toClient).toEqual([]);
  cdpMessage(control.ws, cat(key(0x61), key(0x61, false), key(0xffc9), ptr(1, 1900, 10), ptr(0, 1900, 10), ptr(1, 600, 600)));
  expect(cat(...control.s.toGuest)).toEqual(cat(key(0x61), key(0x61, false), ptr(0, 1900, 10), ptr(0, 1900, 10), ptr(1, 600, 600)));
  cdpMessage(control.ws, cut);
  expect(cat(...control.s.toGuest)).toEqual(cat(key(0x61), key(0x61, false), ptr(0, 1900, 10), ptr(0, 1900, 10), ptr(1, 600, 600)));
});

test('the page\'s clipboard never reaches a viewer: the guest\'s ServerCutText is dropped, the bell beside it goes', async () => {
  const { s, guest } = await openScreen('control');
  const text = new TextEncoder().encode('copied secret');
  const cut = cat(B(3, 0, 0, 0), (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, text.length); return b; })(), text);
  // Split: the cut's header in one frame, its text and a Bell in the next.
  expect(guest.send(cut.subarray(0, 5))).toBe(1);
  guest.send(cat(cut.subarray(5), B(2)));
  expect(s.toClient).toEqual([B(2)]);
});

test('a text frame from the viewer, or a message type off the list, closes the stream', async () => {
  const a = await openScreen('control');
  cdpMessage(a.ws, '{"id":1,"method":"Runtime.evaluate","params":{"expression":"document.cookie"}}');
  expect(a.s.closed).toEqual([1003, 'display stream: RFB is binary']);
  expect(a.s.toGuest).toEqual([]);
  const b = await openScreen('control');
  cdpMessage(b.ws, B(255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
  expect(b.s.closed).toEqual([1008, 'display stream: client message type 255 is not allowed']);
  expect(b.s.toGuest).toEqual([]);
});

test('a display stream closes when its link is revoked, and when its handoff ends; another link\'s stays', async () => {
  const a = await openScreen('control', { k: 'lvl_R' });
  _test.revoked('sbx_A', 'lvl_R');
  expect(a.s.closed).toEqual([1008, 'live link revoked']);

  _test.gates.set('sbx_A', handoff());
  const own = await openScreen('control', { k: 'lvl_H', h: 'hnd_A' });
  const other = await openScreen('control', { k: 'lvl_O' });
  _test.ended(handoff({ status: 'done' }));
  expect(own.s.closed).toEqual([1000, 'handoff done']);
  expect(other.s.closed).toBeUndefined();
  // A stream carries RFB only: no Platinum.* text reaches it.
  expect(other.s.toClient.filter((m) => typeof m === 'string')).toEqual([]);
});

test('a display stream is never held by a handoff: it is the person\'s, like a live link', async () => {
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  const { ws, s, guest } = await openScreen('control');
  guest.send('{"pt":"page","x":0,"y":143,"w":1920,"h":937}');
  cdpMessage(ws, cat(key(0x62), ptr(1, 600, 600)));
  expect(cat(...s.toGuest)).toEqual(cat(key(0x62), ptr(1, 600, 600)));
  guest.send(B(2));
  expect(s.toClient).toEqual([B(2)]);
});

test('a browser whose display does not answer RFB (an older template) closes the stream', async () => {
  _test.setScreenGreetingMs(30);
  const { ws, s } = screenSocket();
  await tagCdpSocket(ws.data, link({ m: 'view' }), { screen: true });
  ws.data.wrapClient(ws);
  await Bun.sleep(80);
  expect(s.closed?.[0]).toBe(1011);
  // And a CDP endpoint answering in its place is not RFB either.
  const b = screenSocket();
  await tagCdpSocket(b.ws.data, link({ m: 'view' }), { screen: true });
  b.ws.data.wrapClient(b.ws).send(new TextEncoder().encode('{"id":1,"result":{}}'));
  expect(b.s.closed).toEqual([1011, 'display stream: the browser\'s display does not speak RFB 3.8']);
});

test('the display stream\'s path opens for a live link only: a preview token there is refused, in any spelling', () => {
  const req = (path: string, host = '3000-01kxa0000000000000000000aa.sbx.example', headers: Record<string, string> = {}) =>
    new Request(`https://${host}${path}`, { headers: { host, upgrade: 'websocket', ...headers } });
  for (const p of ['/.pt/screen?t=preview.sig', '/.pt/screen', '/.PT/screen?t=x', '/.pt/%73creen?t=x', '/x/%2e%70%74/screen?t=x', '/.pt%2fscreen?t=x', '/a/.pt']) {
    const r = screenRefusal(req(p, undefined, { 'x-pt-token': 'preview.sig' }));
    expect(r?.status).toBe(404);
    expect(r?.headers.get('x-pt-edge-verdict')).toBe('live-screen-needs-live-link');
  }
  // CDP paths, another port, and a live token (liveUpgrade's to judge) are not this check's.
  expect(screenRefusal(req('/devtools/browser/x?t=preview.sig'))).toBeNull();
  expect(screenRefusal(req('/?t=preview.sig'))).toBeNull();
  expect(screenRefusal(req('/.pt/screen?t=p', '8080-01kxa0000000000000000000aa.sbx.example'))).toBeNull();
  expect(screenRefusal(req('/.pt/screen?t=lv1.a.b'))).toBeNull();
  expect(screenPathLike('/.ptx/screen')).toBe(false);
  expect(screenPathLike('/apt/screen')).toBe(false);
});

test('Platinum.getLiveInfo says whether the browser streams its display', async () => {
  for (const display of [true, false]) {
    const { ws, s } = socket();
    await tagCdpSocket(ws.data, link(), { display });
    openLive(ws, s);
    cdpMessage(ws, msg({ id: 7, method: 'Platinum.getLiveInfo' }));
    expect(JSON.parse(s.toClient.at(-1)!).result.screen).toBe(display);
  }
});
