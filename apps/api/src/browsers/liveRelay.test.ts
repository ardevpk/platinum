// The control plane's side of a live link and the handoff lock (liveRelay.ts), on fake sockets:
// what a view and a control link's commands become, what an agent's become while a handoff is
// active, the page's own Platinum.* calls, and the guest's events on their way to a link.

import { beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { _test, cdpMessage, CONTEXT_BYTES_PER_ORG, CONTEXT_BYTES_PER_SANDBOX, CONTEXT_EVENT_MAX, CONTEXTS_MAX, tagCdpSocket } from './liveRelay';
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
/** An evaluation's answer whose script threw `Error: <message>` (liveScope.ts thrownAnswer). */
const thrown = (id: number, message: string, sessionId?: string) => {
  const exception = { type: 'object', subtype: 'error', className: 'Error', description: `Error: ${message}` };
  return { id, ...(sessionId ? { sessionId } : {}), result: { result: exception, exceptionDetails: { exceptionId: 1, text: message, lineNumber: 0, columnNumber: 0, exception } } };
};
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
  expect(cdpMessage(ws, msg({ id: 39, method: 'DOM.getOuterHTML', params: { nodeId: 1 }, sessionId: 'S' }))).toBe(false);
  expect(cdpMessage(ws, msg({ id: 40, method: 'Runtime.evaluate', params: { expression: 'waitForCode()', awaitPromise: true, returnByValue: true }, sessionId: 'S' }))).toBe(false);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  cdpMessage(ws, msg({ id: 41, method: 'Target.getTargets', params: {} }));
  // Sent on under an id of the relay's own, so its answer is told from any earlier one.
  const relayId = JSON.parse(s.toGuest.at(-1)!).id;
  expect(relayId).toBeLessThan(0);
  client.send(msg({ id: 40, sessionId: 'S', result: { result: { type: 'string', value: '482913' } } }));
  // An evaluation's answer is withheld as its script throwing the refusal (a CDP error there
  // Playwright reports as a navigation); any other answer as a CDP error.
  const why = 'the answer is withheld: a person has control of this browser (handoff hnd_A); retry once it ends';
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual(thrown(40, why, 'S'));
  client.send(msg({ id: 39, sessionId: 'S', result: { outerHTML: '<input value=482913>' } }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 39, sessionId: 'S', error: { code: -32000, message: why } });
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
  expect(JSON.parse(s.toClient.at(-1)!).result.exceptionDetails.text).toContain('the answer is withheld');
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

test('block "all": right after refusing a Runtime.evaluate in a named context, the relay announces the context again, as Chromium announced it', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const ctx = (id: number, frameId: string, over: object = {}) => ({
    id, origin: 'https://a.example', name: '', uniqueId: `-1.${id}`, auxData: { isDefault: true, type: 'default', frameId }, ...over,
  });
  const utility = ctx(6, 'F', { name: '__utility', auxData: { isDefault: false, type: 'isolated', frameId: 'F' } });
  // Before the handoff: the main world and an isolated one on page session S, and a context on session D.
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(5, 'F') }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: utility }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(1, 'G') }, sessionId: 'D' }));
  _test.started(handoff({ block: 'all' }));
  // During it, one made by the person's navigation.
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(7, 'F') }, sessionId: 'S' }));
  const refuse = (id: number, params: object, sessionId: string) => {
    const n = s.toClient.length;
    expect(cdpMessage(ws, msg({ id, method: 'Runtime.evaluate', params, sessionId }))).toBe(true);
    const out = s.toClient.slice(n).map((m) => JSON.parse(m));
    expect(out[0]).toEqual(thrown(id, 'Runtime.evaluate is refused: a person has control of this browser (handoff hnd_A); retry once it ends', sessionId));
    return out.slice(1);
  };
  const again = (context: object, sessionId: string) => [{ method: 'Runtime.executionContextCreated', params: { context }, sessionId }];
  expect(refuse(1, { expression: 'setUp()', contextId: 5 }, 'S')).toEqual(again(ctx(5, 'F'), 'S'));
  expect(refuse(2, { expression: 'setUp()', uniqueContextId: '-1.6' }, 'S')).toEqual(again(utility, 'S'));
  expect(refuse(3, { expression: 'setUp()', contextId: 7 }, 'S')).toEqual(again(ctx(7, 'F'), 'S'));
  // Not again: the session's default context (none named), and one Chromium has since destroyed,
  // cleared, or whose session detached.
  expect(refuse(4, { expression: '1' }, 'S')).toEqual([]);
  client.send(msg({ method: 'Runtime.executionContextDestroyed', params: { executionContextId: 7, executionContextUniqueId: '-1.7' }, sessionId: 'S' }));
  expect(refuse(5, { expression: 'setUp()', contextId: 7 }, 'S')).toEqual([]);
  client.send(msg({ method: 'Target.detachedFromTarget', params: { sessionId: 'D', targetId: 'TD' } }));
  expect(refuse(6, { expression: 'setUp()', contextId: 1 }, 'D')).toEqual([]);
  client.send(msg({ method: 'Runtime.executionContextsCleared', params: {}, sessionId: 'S' }));
  expect(refuse(7, { expression: 'setUp()', contextId: 5 }, 'S')).toEqual([]);
  expect(s.toGuest).toEqual([]);
});

test('block "input": the agent\'s refused click carries to its next handle lookup in that handoff, and no further', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const h = handoff({ id: 'hnd_I', block: 'input' });
  _test.started(h);
  const call = (id: number) => msg({ id, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'o' }, sessionId: 'S' });
  expect(cdpMessage(ws, call(1))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 1 }, sessionId: 'S' }))).toBe(true);
  // Playwright's cleanup of the attempt (a call that returns a value) runs; its next lookup is refused.
  expect(cdpMessage(ws, msg({ id: 8, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '(h) => h.stop()', objectId: 'i', returnByValue: true }, sessionId: 'S' }))).toBe(true);
  expect(cdpMessage(ws, call(3))).toBe(true);
  expect(cdpMessage(ws, call(4))).toBe(true);
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1, 8, 4]);
  const why = 'Input.dispatchMouseEvent is refused: a person has control of this browser (handoff hnd_I); retry once it ends';
  expect(s.toClient.map((m) => JSON.parse(m))).toEqual([{ id: 2, sessionId: 'S', error: { code: -32000, message: why } }, thrown(3, why, 'S')]);
  // Refused again, then the handoff ends: the read after it is the agent's, untouched, and the
  // next handoff's first read is not answered with the last one's refusal.
  cdpMessage(ws, msg({ id: 5, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }));
  _test.ended({ ...h, status: 'done' });
  expect(cdpMessage(ws, call(6))).toBe(false);
  _test.started({ ...h, id: 'hnd_J' });
  expect(cdpMessage(ws, call(7))).toBe(true);
  expect(JSON.parse(s.toGuest.at(-1)!).id).toBe(7);
  // The review's carry probe: a key refused on tab A does not answer a lookup on tab B, then or
  // 5 s later; nor tab A's own, 5 s later.
  const onB = (id: number) => msg({ id, method: 'Runtime.callFunctionOn', params: { functionDeclaration: 'function(){ return this.body }', objectId: 'b' }, sessionId: 'B' });
  cdpMessage(ws, msg({ id: 9, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  expect(cdpMessage(ws, onB(10))).toBe(true);
  try {
    setSystemTime(new Date(Date.now() + 5000));
    expect(cdpMessage(ws, onB(11))).toBe(true);
    expect(cdpMessage(ws, call(12))).toBe(true);
  } finally { setSystemTime(); }
  expect(s.toGuest.slice(-3).map((m) => JSON.parse(m).id)).toEqual([10, 11, 12]);
});

test('an agent\'s execution contexts are kept small: Chromium\'s fields only, no outsized event, at most CONTEXTS_MAX per connection, charged to its sandbox', async () => {
  const { ws } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const kept = () => [...ws.data.cdp.agent.contexts.values()] as { sessionId: string; context: any; bytes: number }[];
  const bytes = () => kept().reduce((n, v) => n + JSON.stringify(v.context).length, 0);
  // The review's PoC: an isolated world named with 1 MiB, announced on 64 sessions (each attach + Runtime.enable re-announces).
  const name = 'W'.repeat(1 << 20);
  for (let i = 0; i < 64; i++) {
    client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: '://', name: '', uniqueId: `u${i}`, auxData: { isDefault: true, type: 'default', frameId: 'F' } } }, sessionId: `S${i}` }));
    client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 2, origin: '://', name, uniqueId: `w${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: `S${i}` }));
  }
  expect(kept().length).toBe(64);
  expect(kept().some((v) => v.context.name === name)).toBe(false);
  expect(bytes()).toBeLessThan(64 * 200);
  // Only the fields an announcement needs.
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, origin: 'https://a.example', name: 'w', uniqueId: 'u', extra: 'x'.repeat(100), auxData: { isDefault: false, type: 'isolated', frameId: 'F', extra: 'y' } } }, sessionId: 'S0' }));
  expect(kept().at(-1)!.context).toEqual({ id: 3, origin: 'https://a.example', name: 'w', uniqueId: 'u', auxData: { isDefault: false, type: 'isolated', frameId: 'F' } });
  // However many sessions: at most CONTEXTS_MAX, the oldest going first, each event at most CONTEXT_EVENT_MAX.
  const near = 'n'.repeat(CONTEXT_EVENT_MAX - 300);
  for (let i = 0; i < 3 * CONTEXTS_MAX; i++) {
    client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 10 + i, origin: '://', name: near, uniqueId: `x${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: `T${i % 700}` }));
  }
  expect(kept().length).toBe(CONTEXTS_MAX);
  expect(kept().at(-1)!.context.id).toBe(10 + 3 * CONTEXTS_MAX - 1);
  expect(bytes()).toBeLessThanOrEqual(CONTEXTS_MAX * CONTEXT_EVENT_MAX);
  // What it keeps is charged to its sandbox: exactly what it holds.
  const held = kept().reduce((n, v) => n + v.bytes, 0);
  expect(_test.contextBudget().heldBytes).toBe(held);
  // A detached session's go with it, and their charge.
  const t5 = kept().filter((v) => v.sessionId === 'T5');
  expect(t5.length).toBeGreaterThan(0);
  client.send(msg({ method: 'Target.detachedFromTarget', params: { sessionId: 'T5' } }));
  expect(kept().filter((v) => v.sessionId === 'T5').length).toBe(0);
  expect(_test.contextBudget().heldBytes).toBe(held - t5.reduce((n, v) => n + v.bytes, 0));
  // Many connections to one sandbox: together at most CONTEXT_BYTES_PER_SANDBOX; a closed one gives its share back.
  const more = [];
  for (let c = 0; c < 8; c++) {
    const o = socket();
    await tagCdpSocket(o.ws.data);
    const oc = o.ws.data.wrapClient(o.ws);
    for (let i = 0; i < CONTEXTS_MAX; i++) {
      oc.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: i, origin: '://', name: near, uniqueId: `c${c}.${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: 'S' }));
    }
    more.push(o.ws);
  }
  expect(_test.contextBudget().busiestSandboxBytes).toBeLessThanOrEqual(CONTEXT_BYTES_PER_SANDBOX);
  expect(_test.contextBudget().refusedSandbox).toBeGreaterThan(0);
  for (const w of [ws, ...more]) w.readyState = 3;
  _test.sweep();
  expect(_test.contextBudget().heldBytes).toBe(0);
});

test('block "all": a withheld answer is followed by the one context its evaluation named announced again, once in the handoff; other contexts, and their handles, stay', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const ctx = (id: number, sessionId: string) => ({ id, origin: 'https://a.example', name: '', uniqueId: `-1.${id}`, auxData: { isDefault: true, type: 'default', frameId: `F${sessionId}` } });
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(1, 'S') }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(2, 'S') }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(3, 'D') }, sessionId: 'D' }));
  // In flight when the handoff starts: Playwright setting context 1 up (a Runtime.evaluate naming it),
  // Puppeteer setting context 3 up (a callFunctionOn naming it), an evaluate on an object (no
  // context named: Playwright's page.evaluate), and a DOM read.
  cdpMessage(ws, msg({ id: 40, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 1 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 43, method: 'Runtime.callFunctionOn', params: { functionDeclaration: 'setUp', executionContextId: 3 }, sessionId: 'D' }));
  cdpMessage(ws, msg({ id: 42, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'utility' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 41, method: 'DOM.getDocument', params: {}, sessionId: 'S' }));
  _test.started(handoff({ block: 'all' }));
  const why = 'the answer is withheld: a person has control of this browser (handoff hnd_A); retry once it ends';
  const out = (send: () => void) => { const n = s.toClient.length; send(); return s.toClient.slice(n).map((m) => JSON.parse(m)); };
  expect(out(() => client.send(msg({ id: 40, sessionId: 'S', result: { result: { type: 'object', className: 'UtilityScript', objectId: 'o1' } } })))).toEqual([
    thrown(40, why, 'S'), { method: 'Runtime.executionContextCreated', params: { context: ctx(1, 'S') }, sessionId: 'S' },
  ]);
  expect(out(() => client.send(msg({ id: 43, sessionId: 'D', result: { result: { type: 'object', objectId: 'u3' } } })))).toEqual([
    thrown(43, why, 'D'), { method: 'Runtime.executionContextCreated', params: { context: ctx(3, 'D') }, sessionId: 'D' },
  ]);
  // No context named: nothing announced, so the handles the agent holds in its contexts stay.
  expect(out(() => client.send(msg({ id: 42, sessionId: 'S', result: { result: { type: 'number', value: 1 } } })))).toEqual([thrown(42, why, 'S')]);
  expect(out(() => client.send(msg({ id: 41, sessionId: 'S', result: { root: { nodeId: 1 } } })))).toEqual([{ id: 41, sessionId: 'S', error: { code: -32000, message: why } }]);
});

test('block "all": withheld answers do not amplify: many evaluations in flight naming contexts announce each context at most once in the handoff', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  // The review's withheld-amp shape: 250 worlds on one session, 1000 evaluations in flight before the handoff.
  for (let i = 1; i <= 250; i++) client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: i, origin: '://', name: `w${i}`, uniqueId: `u${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: 'S' }));
  for (let i = 0; i < 1000; i++) {
    cdpMessage(ws, msg({ id: 1000 + i, method: 'Runtime.evaluate', params: { expression: 'new Promise(r => setTimeout(r, 1500))', awaitPromise: true, ...(i % 2 ? { contextId: 1 + (i % 250) } : {}) }, sessionId: 'S' }));
  }
  _test.started(handoff({ block: 'all' }));
  const n = s.toClient.length;
  for (let i = 0; i < 1000; i++) client.send(msg({ id: 1000 + i, sessionId: 'S', result: { result: { type: 'undefined' } } }));
  const sent = s.toClient.slice(n).map((m) => JSON.parse(m));
  const again = sent.filter((m) => m.method === 'Runtime.executionContextCreated');
  expect(sent.length - again.length).toBe(1000);
  // 500 named a context, the last 256 of them are kept (INFLIGHT_MAX), 125 distinct contexts among those.
  expect(again.length).toBe(new Set(again.map((m) => m.params.context.id)).size);
  expect(again.length).toBeLessThanOrEqual(256);
  // A later handoff announces again: once per context per handoff.
  _test.ended(handoff({ block: 'all', status: 'done' }));
  cdpMessage(ws, msg({ id: 5000, method: 'Runtime.evaluate', params: { expression: '1', contextId: 7 }, sessionId: 'S' }));
  _test.started(handoff({ id: 'hnd_B', block: 'all' }));
  const m = s.toClient.length;
  client.send(msg({ id: 5000, sessionId: 'S', result: { result: { type: 'number', value: 1 } } }));
  expect(s.toClient.slice(m).map((x) => JSON.parse(x).method ?? 'answer')).toEqual(['answer', 'Runtime.executionContextCreated']);
});

test('what an agent can make one connection keep of its own strings is bounded: no long id is noted or carried, an answer settles its note, at most INFLIGHT_MAX wait', async () => {
  const { ws } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const agent = ws.data.cdp.agent;
  const kept = () => [...agent.inflight].reduce((n: number, [k, v]: [string, any]) => n + k.length + (v.uniqueContextId?.length ?? 0) + (v.sessionId?.length ?? 0), 0)
    + [...agent.gate.refusedAction].reduce((n: number, [k, v]: [string, any]) => n + k.length + v.message.length, 0);
  // The review's PoC (no handoff): 256 evaluates naming a 1 MiB unique context id, and 64 more on 1 MiB session ids.
  const big = 'u'.repeat(1 << 20);
  for (let i = 0; i < 256; i++) cdpMessage(ws, msg({ id: i + 1, method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: big + i } }));
  for (let i = 0; i < 64; i++) cdpMessage(ws, msg({ id: 1000 + i, method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: big + i }));
  expect(agent.inflight.size).toBe(0);
  // The carry PoC: 64 refused `Input.<1 MiB>` (and 64 refused inputs on 1 MiB sessions) during a handoff.
  const h = handoff({ id: 'hnd_M', block: 'input' });
  _test.started(h);
  for (let i = 0; i < 64; i++) cdpMessage(ws, msg({ id: 2000 + i, method: `Input.${'x'.repeat(1 << 20)}`, params: {}, sessionId: `S${i}` }));
  for (let i = 0; i < 64; i++) cdpMessage(ws, msg({ id: 3000 + i, method: 'Input.insertText', params: { text: 'x' }, sessionId: big + i }));
  _test.ended({ ...h, status: 'done' });
  expect(agent.gate.refusedAction.size).toBe(0);
  expect(kept()).toBe(0);
  // Chromium's own shapes are noted, and settled by their answers, with or without a handoff.
  cdpMessage(ws, msg({ id: 4000, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 3 }, sessionId: 'A'.repeat(32) }));
  cdpMessage(ws, msg({ id: 4001, method: 'Runtime.evaluate', params: { expression: 'setUp()', uniqueContextId: '-4105553476254093939.-5466496442315839416' } }));
  expect(agent.inflight.size).toBe(2);
  client.send(msg({ id: 4000, result: { result: { type: 'object', objectId: 'o' } }, sessionId: 'A'.repeat(32) }));
  client.send(msg({ id: 4001, result: { result: { type: 'object', objectId: 'p' } } }));
  expect(agent.inflight.size).toBe(0);
  _test.started({ ...h, id: 'hnd_N' });
  cdpMessage(ws, msg({ id: 4002, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 4 }, sessionId: 'S' }));
  expect(agent.inflight.size).toBe(1);
  client.send(msg({ id: 4002, result: { result: { type: 'object', objectId: 'q' } }, sessionId: 'S' }));
  expect(agent.inflight.size).toBe(0);
  _test.ended({ ...h, id: 'hnd_N', status: 'done' });
  // Never answered: at most INFLIGHT_MAX wait, the latest.
  for (let i = 0; i < 1000; i++) cdpMessage(ws, msg({ id: 5000 + i, method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: 'S' }));
  expect(agent.inflight.size).toBe(256);
  expect([...agent.inflight.keys()].at(-1)).toBe('S\n5999');
});

test('one org cannot take the process\'s context budget: each org keeps at most CONTEXT_BYTES_PER_ORG, the others keep theirs, and refusals are logged', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const conns: any[] = [];
  try {
    const near = 'n'.repeat(CONTEXT_EVENT_MAX - 300);
    const fill = async (org: string, sbx: string, n: number) => {
      const o = socket(3000, sbx);
      o.ws.data.orgId = org;
      await tagCdpSocket(o.ws.data);
      const c = o.ws.data.wrapClient(o.ws);
      for (let i = 0; i < n; i++) c.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: i, origin: '://', name: near, uniqueId: `${sbx}.${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: 'S' }));
      conns.push(o.ws);
      return o.ws.data.cdp.agent;
    };
    // The review's PoC: one org, many sandboxes, each connection at its cap.
    for (let x = 0; x < 16; x++) for (let j = 0; j < 4; j++) await fill('org_attacker', `sbx_X${x}`, CONTEXTS_MAX);
    expect(_test.orgContextBudget().busiestSandboxBytes).toBeLessThanOrEqual(CONTEXT_BYTES_PER_ORG);
    expect(_test.orgContextBudget().heldBytes).toBeLessThanOrEqual(CONTEXT_BYTES_PER_ORG);
    // Another org's agent still keeps its contexts.
    const victim = await fill('org_victim', 'sbx_V', 10);
    expect(victim.contexts.size).toBe(10);
    expect(warn.mock.calls.some((c) => String(c[0]).startsWith('[browsers] live contexts, per org:'))).toBe(true);
  } finally {
    for (const w of conns) w.readyState = 3;
    _test.sweep();
    warn.mockRestore();
  }
  expect(_test.orgContextBudget().heldBytes).toBe(0);
  expect(_test.contextBudget().heldBytes).toBe(0);
});

test('block "all": the once-per-hold record of contexts announced again starts afresh after a time with no hold, even under the same hold id (a fence\'s)', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u1', auxData: { isDefault: true, type: 'default', frameId: 'F' } } }, sessionId: 'S' }));
  const episode = () => {
    cdpMessage(ws, msg({ id: 7, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 1 }, sessionId: 'S' }));
    _test.gates.set('sbx_A', handoff({ id: 'unconfirmed', block: 'all' }));
    const n = s.toClient.length;
    client.send(msg({ id: 7, sessionId: 'S', result: { result: { type: 'object', objectId: 'o' } } }));
    const out = s.toClient.slice(n).map((m) => JSON.parse(m).method ?? 'answer');
    _test.gates.delete('sbx_A');
    // The agent's client sees a message with no hold.
    client.send(msg({ method: 'Page.frameStoppedLoading', params: { frameId: 'F' }, sessionId: 'S' }));
    return out;
  };
  expect(episode()).toEqual(['answer', 'Runtime.executionContextCreated']);
  expect(episode()).toEqual(['answer', 'Runtime.executionContextCreated']);
});

test('block "all": the once-per-hold record also starts afresh when the agent sends something with no hold, though Chromium sends it nothing meanwhile', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u1', auxData: { isDefault: true, type: 'default', frameId: 'F' } } }, sessionId: 'S' }));
  const episode = (id: number) => {
    // Sent with no hold (it is also what is noted), and nothing from Chromium between holds.
    expect(cdpMessage(ws, msg({ id, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 1 }, sessionId: 'S' }))).toBe(false);
    _test.gates.set('sbx_A', handoff({ id: 'unconfirmed', block: 'all' }));
    const n = s.toClient.length;
    client.send(msg({ id, sessionId: 'S', result: { result: { type: 'object', objectId: 'o' } } }));
    _test.gates.delete('sbx_A');
    return s.toClient.slice(n).map((m) => JSON.parse(m).method ?? 'answer');
  };
  expect(episode(7)).toEqual(['answer', 'Runtime.executionContextCreated']);
  expect(episode(8)).toEqual(['answer', 'Runtime.executionContextCreated']);
});
