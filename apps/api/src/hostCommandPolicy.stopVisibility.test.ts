// The stop deadline must outlive the host's own prefault budget.
//
// THE BUG THIS FENCES: stopping a sandbox that was resumed from a stop-snap makes
// the host-agent wait for cloud-hypervisor's UFFD background prefault to confirm
// before it writes a memory snapshot (snapshotting mid-prefault yields an image
// that restores a braindead guest). That wait is sized by guest RAM —
// prefaultWaitBudget() in hosts/host-agent/cmd/host-agent/pause.go: 45 s + 30 s/GiB,
// capped at 900 s, with an unknown size getting the cap.
//
// The control plane's reconciler (reconciler.ts §3.1) declares any in_progress
// command past visibility_timeout_s a host-agent crash. With sandbox.stop pinned at
// a flat 120 s, every stop whose prefault wait ran longer got that verdict while the
// host was working correctly — and the verdict is destructive, not cosmetic: the
// command row goes terminal, so the host's real completion lands on a finished row
// and is dropped as a duplicate (api/hosts.ts origCmd.finishedAt), AND the guest is
// still alive throughout, so the stuck-transition sweep pings it, sees 'alive', and
// enqueues a SECOND sandbox.stop on top of the first.
//
// So the property under test is a strict inequality, checked against an INDEPENDENT
// transcription of the host's formula (not by calling the CP's own helper twice):
//
//     cpVisibilityTimeout(ramMb)  >  hostPrefaultBudget(ramMb)     for every ramMb
//
// plus a drift guard that reads pause.go and fails if the constants this test
// mirrors have moved — the forcing function that makes a change to one end notice
// the other.
//
// Run: cd apps/api && bun test src/hostCommandPolicy.stopVisibility.test.ts
import { test, expect, describe, mock, beforeEach } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// ── stub DB ─────────────────────────────────────────────────────────────────
// `execute` answers the ram_mb lookup; `insert().values()` captures the row that
// would have gone into host_commands. `select` exists only because the egress
// replay reaches for it on fresh-TAP ops, which this file does not exercise.
let ramRow: { ramMb: unknown } | null = null;
let executes = 0;
let executeThrows = false;
let enqueued: any = null;

const stubDb = {
  execute: async (_q: unknown) => {
    executes++;
    if (executeThrows) throw new Error('connection reset');
    return ramRow ? [ramRow] : [];
  },
  select: () => { throw new Error('stopVisibility stub: no select expected'); },
  insert: (_t: unknown) => ({ values: async (v: any) => { enqueued = v; } }),
};
mock.module('./db/client', () => ({ db: stubDb }));

const {
  enqueueHostCommand,
  stopVisibilityTimeoutS,
  hostPrefaultBudgetS,
  policyFor,
  PREFAULT_GATED_OPS,
  PREFAULT_HOST_CEILING_S,
  STOP_WORK_SLACK_S,
} = await import('./hostCommandPolicy');

beforeEach(() => {
  ramRow = { ramMb: 8192 };
  executes = 0; executeThrows = false; enqueued = null;
});

// ── the reference: hosts/host-agent/cmd/host-agent/pause.go ─────────────────
//
// Transcribed from prefaultWaitBudget(), Go semantics included. Go computes in
// integer nanoseconds — `45*time.Second + time.Duration(ramMb)*30*time.Second/1024`
// — so the per-GiB term truncates DOWN, and the cap is applied to the total. This
// is deliberately NOT hostPrefaultBudgetS(): a test that called the CP's own mirror
// would pass even if both ends drifted together in the wrong direction.
const HOST_CEILING_S = 900;
function hostBudgetS(ramMb: number): number {
  if (ramMb <= 0) return HOST_CEILING_S;                 // unknown size → the cap
  const ns = 45e9 + Math.trunc((ramMb * 30e9) / 1024);
  return Math.min(ns / 1e9, HOST_CEILING_S);
}

// ── 1. THE INVARIANT ────────────────────────────────────────────────────────

describe('CP stop deadline is strictly later than the host prefault budget', () => {
  // The sizes named in the task plus the boundaries that the two formulas round
  // in opposite directions at: sub-GiB, either side of a GiB, and either side of
  // the 29184 MiB point where the host's budget saturates its cap.
  const SIZES = [0, 512, 8192, 16384, 32768, 1, 1023, 1024, 1025, 29183, 29184, 29185];

  for (const ramMb of SIZES) {
    test(`ramMb=${ramMb}`, () => {
      const host = hostBudgetS(ramMb);
      const cp = stopVisibilityTimeoutS(ramMb);
      expect(cp, `CP deadline ${cp}s must exceed host budget ${host}s at ramMb=${ramMb}`)
        .toBeGreaterThan(host);
      // Not merely greater — greater by the slack that has to cover the snapshot
      // write happening AFTER the wait, poll-to-execute lag, and clock skew.
      expect(cp - host).toBeGreaterThanOrEqual(STOP_WORK_SLACK_S);
    });
  }

  test('the whole accepted range holds, not just the sampled sizes', () => {
    // ramMb is validated to <= 32768 in POST /v1/sandboxes; sweep past it anyway,
    // since raising that ceiling must not silently reopen this bug.
    for (let ramMb = 0; ramMb <= 40960; ramMb += 7) {
      expect(stopVisibilityTimeoutS(ramMb)).toBeGreaterThan(hostBudgetS(ramMb));
    }
  });

  test('an unknown size gets the MOST generous deadline, never the floor', () => {
    // Guessing small is the guess that reaps a live host. null/undefined/NaN/0 and
    // a negative all mean "we do not know", and all resolve to the cap-based value.
    const unknown = PREFAULT_HOST_CEILING_S + STOP_WORK_SLACK_S;
    for (const v of [null, undefined, NaN, 0, -1, 'nonsense' as any]) {
      expect(stopVisibilityTimeoutS(v)).toBe(unknown);
      expect(hostPrefaultBudgetS(v)).toBe(PREFAULT_HOST_CEILING_S);
    }
    expect(unknown).toBe(1020);
  });

  test('a small guest still fails loud fast — the point of a short timeout', () => {
    // The property the flat 120 s existed to provide must survive. A pt-base-class
    // box gets minutes, not the 17 the cap would hand out if we had just raised the
    // constant for everyone.
    expect(stopVisibilityTimeoutS(512)).toBe(180);
    expect(stopVisibilityTimeoutS(768)).toBeLessThan(300);
    // …while the guests that can justify it get the long ones.
    expect(stopVisibilityTimeoutS(8192)).toBe(405);
    expect(stopVisibilityTimeoutS(16384)).toBe(645);
    expect(stopVisibilityTimeoutS(32768)).toBe(1020);
  });

  test('the deadline never DROPS below the old flat value', () => {
    // A regression that made some size shorter than 120 s would be a new bug wearing
    // the fix's clothes.
    const flat = policyFor('sandbox.stop').visibilityTimeoutS;
    expect(flat).toBe(120);
    for (let ramMb = 0; ramMb <= 32768; ramMb += 13) {
      expect(stopVisibilityTimeoutS(ramMb)).toBeGreaterThanOrEqual(flat);
    }
  });
});

// ── 2. the enqueue path actually writes it ──────────────────────────────────

describe('enqueueHostCommand applies the per-row deadline', () => {
  test('sandbox.stop looks the guest up and queues the RAM-derived deadline', async () => {
    ramRow = { ramMb: 16384 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(executes).toBe(1);
    expect(enqueued.visibilityTimeoutS).toBe(645);
    expect(enqueued.visibilityTimeoutS).toBeGreaterThan(hostBudgetS(16384));
  });

  test('sandbox.pause too — it has no host handler yet, and must be sized when it grows one', async () => {
    ramRow = { ramMb: 32768 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.pause', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(1020);
  });

  test('a sandbox row that has vanished mid-flight gets the unknown-size deadline', async () => {
    ramRow = null;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(1020);
  });

  test('a DB failure DEGRADES to the generous deadline — it does not fail the stop', async () => {
    // Opposite of the egress replay's fail-closed rule, on purpose: not knowing the
    // size costs crash-detection latency, whereas refusing to enqueue would fail a
    // user's stop (or strand a reaper's) on a transient blip.
    executeThrows = true;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued).not.toBeNull();
    expect(enqueued.visibilityTimeoutS).toBe(1020);
  });

  test('an explicit caller override still wins, and skips the lookup', async () => {
    await enqueueHostCommand({
      hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop',
      payload: { sandboxId: 'sbx_1' }, visibilityTimeoutS: 42,
    });
    expect(enqueued.visibilityTimeoutS).toBe(42);
    expect(executes).toBe(0);
  });

  test('non-gated ops keep the table value and grow NO query', async () => {
    // sandbox.exec is a hot path; a per-call sandbox lookup would be a real cost.
    for (const op of ['sandbox.exec', 'sandbox.delete', 'sandbox.snapshot', 'sandbox.archive']) {
      executes = 0; enqueued = null;
      await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op, payload: { sandboxId: 'sbx_1' } });
      expect(executes, `${op} must not query the sandbox row`).toBe(0);
      expect(enqueued.visibilityTimeoutS, op).toBe(policyFor(op).visibilityTimeoutS);
    }
  });

  test('a host-scoped stop (no sandboxId) falls back to the table value', async () => {
    await enqueueHostCommand({ hostId: 'h1', sandboxId: null, op: 'sandbox.stop', payload: {} });
    expect(executes).toBe(0);
    expect(enqueued.visibilityTimeoutS).toBe(120);
  });
});

// ── 3. drift guard: the two ends must move together ─────────────────────────

describe('the host formula this test mirrors has not moved', () => {
  const PAUSE_GO = join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent/pause.go');

  test('pause.go is where we think it is', () => {
    expect(existsSync(PAUSE_GO), `expected the host prefault budget at ${PAUSE_GO}`).toBe(true);
  });

  test('prefaultWaitBudget still uses 45 s + 30 s/GiB capped at 900 s', () => {
    // If this fails, the host changed its budget and the CP's mirror
    // (PREFAULT_HOST_* in hostCommandPolicy.ts) plus hostBudgetS() above must be
    // updated in the same change. That is the whole point of the guard: neither end
    // of this invariant may move alone.
    const src = readFileSync(PAUSE_GO, 'utf8');
    const fn = src.slice(src.indexOf('func prefaultWaitBudget('));
    expect(fn.length, 'prefaultWaitBudget not found in pause.go').toBeGreaterThan(100);
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('45*time.Second');
    expect(body).toContain('30*time.Second/1024');
    // The ceiling lives in a named constant now, so assert on that declaration
    // rather than on a literal inside the function.
    expect(src).toContain(`const prefaultCeilingMax = ${PREFAULT_HOST_CEILING_S} * time.Second`);
    expect(body).toContain('ceiling := prefaultCeilingMax');
    // Unknown size returns the ceiling, not the floor — the CP mirrors this.
    expect(body).toContain('if ramMb <= 0 {');
    expect(body).toContain('return ceiling');
  });

  test('the operator knob CANNOT raise the host above the CP ceiling', () => {
    // The invariant used to rest on a comment telling operators not to raise
    // PT_PREFAULT_WAIT_MAX_S past the ceiling. A knob that can reintroduce a
    // data-loss bug when turned the wrong way is not a knob, so the host clamps
    // it. Lowering must still work — that direction is always safe, since the
    // host then gives up before the CP would ever reap it.
    const src = readFileSync(PAUSE_GO, 'utf8');
    const fn = src.slice(src.indexOf('func prefaultWaitBudget('));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('PT_PREFAULT_WAIT_MAX_S');
    expect(body, 'the override must be clamped to the compiled-in ceiling, not merely documented')
      .toContain('if ceiling > prefaultCeilingMax {');
    expect(body).toContain('ceiling = prefaultCeilingMax');
    // Each end names the other file, so a reader of either finds the pair.
    const cp = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
    expect(cp).toContain('PT_PREFAULT_WAIT_MAX_S');
    expect(cp).toContain('hosts/host-agent/cmd/host-agent/pause.go');
    expect(src).toContain('apps/api/src/hostCommandPolicy.ts');
  });

  test('every gated op is one the host can actually block in', () => {
    // pauseAndSave holds the prefault gate, and main.go reaches it from exactly one
    // op today. A new gated op added here without a host handler is harmless; a host
    // handler that starts blocking WITHOUT being listed here is the regression.
    expect([...PREFAULT_GATED_OPS].sort()).toEqual(['sandbox.pause', 'sandbox.stop']);
    for (const op of PREFAULT_GATED_OPS) {
      expect(policyFor(op).visibilityTimeoutS, `${op} must still have a table fallback`).toBe(120);
    }
  });
});
