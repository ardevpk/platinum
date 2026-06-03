// Guards deriveAgentReady (#3, 2026-06-03): agent_ready reflects the in-VM
// agent's ping liveness from the 30s heartbeat, with a >=2-miss debounce so a
// single transient vsock miss on a healthy guest can't raise a false alarm.
// The original disk_stats-based probe false-flagged 34/36 healthy sandboxes
// (older baked agents lack disk_stats) — this locks in the corrected semantics.
import { test, expect } from 'bun:test';
import { deriveAgentReady, LIVE_STALE_MS } from './sandboxes';

const now = () => new Date().toISOString();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

test('null when not running', () => {
  expect(deriveAgentReady({ state: 'stopped', metadata: { agent: { ready: true, at: now() } } })).toBeNull();
  expect(deriveAgentReady({ state: 'starting', metadata: { agent: { ready: true, at: now() } } })).toBeNull();
});

test('null when no sample or stale', () => {
  expect(deriveAgentReady({ state: 'running', metadata: {} })).toBeNull();
  expect(deriveAgentReady({ state: 'running', metadata: { agent: { ready: true } } })).toBeNull(); // no `at`
  expect(deriveAgentReady({ state: 'running', metadata: { agent: { ready: true, at: ago(LIVE_STALE_MS + 5_000) } } })).toBeNull();
});

test('true when last ping succeeded', () => {
  expect(deriveAgentReady({ state: 'running', metadata: { agent: { ready: true, at: now(), misses: 0 } } })).toBe(true);
});

test('debounce: a single miss stays true, sustained misses go false', () => {
  expect(deriveAgentReady({ state: 'running', metadata: { agent: { ready: false, at: now(), misses: 1 } } })).toBe(true);
  expect(deriveAgentReady({ state: 'running', metadata: { agent: { ready: false, at: now(), misses: 2 } } })).toBe(false);
  expect(deriveAgentReady({ state: 'running', metadata: { agent: { ready: false, at: now(), misses: 5 } } })).toBe(false);
});
