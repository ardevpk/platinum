// The restricted-CDP filter (cdp-filter.cjs) and extensions: a content script's isolated world
// (origin chrome-extension://) is never announced to a client, and a command may name only an
// execution context the connection was told of on that session (a page's world, a world it made).
// extensions.e2e.test.ts runs the same against a real Chromium with an extension loaded.

import { expect, test } from 'bun:test';

type Sessions = Map<string, { targetId?: string; type?: string; url?: string }>;
const filter = require('./cdp-filter.cjs') as {
  command(text: string, sessions: Sessions, st?: any): { forward?: string; reply?: string };
  event(text: string, sessions: Sessions, st?: any): string | null;
  newState(sessions?: Sessions): any;
};
const sessions: Sessions = new Map([['S', { targetId: 'T', type: 'page', url: 'https://a.example/' }]]);
const created = (id: number, origin: string, uniqueId: string, name = '') =>
  JSON.stringify({ method: 'Runtime.executionContextCreated', sessionId: 'S', params: { context: { id, origin, name, uniqueId, auxData: { frameId: 'T' } } } });
const refused = (st: any, m: object) => {
  const v = filter.command(JSON.stringify({ id: 1, sessionId: 'S', ...m }), sessions, st);
  return v.reply ? JSON.parse(v.reply).error.message as string : null;
};

test('an extension\'s world is never announced; a page\'s is, and only it may be named', () => {
  const st = filter.newState(sessions);
  expect(filter.event(created(1, 'https://a.example', 'u-page'), sessions, st)).not.toBeNull();
  expect(filter.event(created(2, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'u-ext', 'My Wallet'), sessions, st)).toBeNull();
  expect(filter.event(JSON.stringify({ method: 'Runtime.executionContextDestroyed', sessionId: 'S', params: { executionContextId: 2 } }), sessions, st)).toBeNull();
  expect(filter.event(JSON.stringify({ method: 'Runtime.executionContextDestroyed', sessionId: 'S', params: { executionContextId: 1 } }), sessions, st)).not.toBeNull();

  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 } })).toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u-page' } })).toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1' } })).toBeNull();
  for (const m of [
    { method: 'Runtime.evaluate', params: { expression: 'chrome.runtime.id', contextId: 2 } },
    { method: 'Runtime.evaluate', params: { expression: '1', contextId: 3 } },
    { method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u-ext' } },
    { method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', executionContextId: 2 } },
    { method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', uniqueContextId: 'u-ext' } },
    { method: 'Runtime.compileScript', params: { expression: '1', sourceURL: '', persistScript: true, executionContextId: 2 } },
    { method: 'Runtime.runScript', params: { scriptId: '1', executionContextId: 2 } },
    { method: 'Runtime.globalLexicalScopeNames', params: { executionContextId: 2 } },
    { method: 'Runtime.addBinding', params: { name: 'b', executionContextId: 2 } },
    { method: 'Runtime.addBinding', params: { name: 'b', executionContextName: 'My Wallet' } },
    { method: 'DOM.resolveNode', params: { nodeId: 1, executionContextId: 2 } },
  ]) expect(refused(st, m)).toContain('names an execution context this connection was not told of');
  // A context of another session is not this one's.
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: 'S2' })).not.toBeNull();
});

test('a world the client makes (Page.createIsolatedWorld) is one it may name, by the answer alone', () => {
  const st = filter.newState(sessions);
  const ask = filter.command(JSON.stringify({ id: 7, sessionId: 'S', method: 'Page.createIsolatedWorld', params: { frameId: 'T', worldName: 'mine' } }), sessions, st);
  expect(ask.forward).toBeDefined();
  expect(filter.event(JSON.stringify({ id: 7, sessionId: 'S', result: { executionContextId: 9 } }), sessions, st)).not.toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 9 } })).toBeNull();
  // An answer to something else names nothing.
  expect(filter.event(JSON.stringify({ id: 8, sessionId: 'S', result: { executionContextId: 10 } }), sessions, st)).not.toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 10 } })).not.toBeNull();
});
