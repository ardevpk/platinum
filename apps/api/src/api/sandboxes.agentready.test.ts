// Guards deriveAgentReady (#3, 2026-06-03): agent_ready reflects the in-VM
// agent's ping liveness from the 30s heartbeat, with a >=2-miss debounce so a
// single transient vsock miss on a healthy guest can't raise a false alarm.
// The original disk_stats-based probe false-flagged 34/36 healthy sandboxes
// (older baked agents lack disk_stats) — this locks in the corrected semantics.
import { test, expect } from 'bun:test';
import { deriveAgentReady, deriveRuntimeReadiness, LIVE_STALE_MS } from './sandboxes';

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

// deriveRuntimeReadiness: the in-VM runtime's OWN readiness, distinct from the
// agent-liveness field above. This is the fix for the Kortix incident where a
// live agent (agent_ready:true) masked a runtime that had failed to init and
// could never become ready — the CP now surfaces runtime_ready:false + reason.
test('runtime: unknown when not running or no sample', () => {
  expect(deriveRuntimeReadiness({ state: 'stopped', metadata: { agent: { runtimeReady: false, at: now() } } }))
    .toEqual({ runtime_ready: null, runtime_reason: null });
  expect(deriveRuntimeReadiness({ state: 'running', metadata: {} }))
    .toEqual({ runtime_ready: null, runtime_reason: null });
});

test('runtime: absent verdict is UNKNOWN, not not-ready (plain non-Kortix image)', () => {
  // agent is alive but the image exposes no runtime health endpoint → no opinion.
  expect(deriveRuntimeReadiness({ state: 'running', metadata: { agent: { ready: true, at: now() } } }))
    .toEqual({ runtime_ready: null, runtime_reason: null });
});

test('runtime: ready true clears reason', () => {
  expect(deriveRuntimeReadiness({ state: 'running', metadata: { agent: { runtimeReady: true, runtimeReadyAt: now() } } }))
    .toEqual({ runtime_ready: true, runtime_reason: null });
});

test('runtime: NOT ready surfaces the reason (the incident case)', () => {
  expect(deriveRuntimeReadiness({ state: 'running', metadata: { agent: { ready: true, at: now(), runtimeReady: false, runtimeReadyAt: now(), runtimeReason: 'initial_opencode_session_failed' } } }))
    .toEqual({ runtime_ready: false, runtime_reason: 'initial_opencode_session_failed' });
});

test('runtime: aged-out verdict reads UNKNOWN, not stale', () => {
  expect(deriveRuntimeReadiness({ state: 'running', metadata: { agent: { runtimeReady: false, runtimeReadyAt: ago(LIVE_STALE_MS + 5_000), runtimeReason: 'x' } } }))
    .toEqual({ runtime_ready: null, runtime_reason: null });
});
