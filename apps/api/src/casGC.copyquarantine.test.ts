// The CAS sweep must move chunks without pulling them through this process.
//
// Reading each chunk into an ArrayBuffer to copy it is what OOM-killed the
// production control plane eight times between 2026-08-07 and 2026-08-09. The
// buffers were NATIVE, so the JS heap stayed at 0.57 GB, the collector felt no
// pressure, and nothing was reclaimed: a sweep pulled 2.3 GB from Scaleway and
// RSS tracked it almost 1:1 until the cgroup killed the process. Because the
// sweep was scheduled 15 minutes after every boot, each kill scheduled the next
// one, and prod froze roughly hourly for two days.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, afterEach } from 'bun:test';
import {
  normalizeEtag, msUntilNextRun, quarantineChunk, __setCopyImpl, type CopyFn,
} from './casGC';

afterEach(() => __setCopyImpl(null));

const CFG: any = {
  bucket: 'b', endpoint: 'https://s3.example', access: 'a', secret: 's',
  region: 'r', prefix: 'p',
};

// ── normalizeEtag ───────────────────────────────────────────────────────────
// Found by a live canary against Scaleway, not by review.

test('an ETag from a response BODY equals the same ETag from a HEADER', () => {
  // CopyObject returns it XML-escaped in the body; stat() returns it quoted in
  // a header. Comparing the raw forms is false for a byte-perfect copy — and a
  // mismatch REFUSES the quarantine, so this would have reclaimed nothing at
  // all, for ever, while reporting success.
  const fromBody = '&#34;24c8b42e9f4d53ef58987e469baaad49&#34;';
  const fromHeader = '"24c8b42e9f4d53ef58987e469baaad49"';
  expect(fromBody).not.toBe(fromHeader);                       // the trap
  expect(normalizeEtag(fromBody)).toBe(normalizeEtag(fromHeader)); // the fix
  expect(normalizeEtag(fromBody)).toBe('24c8b42e9f4d53ef58987e469baaad49');
});

test('normalizeEtag handles &quot;, whitespace and absence', () => {
  expect(normalizeEtag('&quot;abc&quot;')).toBe('abc');
  expect(normalizeEtag('  "abc"  ')).toBe('abc');
  expect(normalizeEtag('abc')).toBe('abc');
  expect(normalizeEtag(null)).toBeNull();
  expect(normalizeEtag(undefined)).toBeNull();
  expect(normalizeEtag('""')).toBeNull();
});

// ── msUntilNextRun ──────────────────────────────────────────────────────────

const AT = (iso: string) => Date.parse(iso);
const H = 3600_000;

test('waits for today\'s anchor when it is still ahead', () => {
  expect(msUntilNextRun(AT('2026-08-09T01:00:00Z'), 4, 0, 0)).toBe(3 * H);
});

test('rolls to tomorrow once the anchor has passed', () => {
  expect(msUntilNextRun(AT('2026-08-09T05:00:00Z'), 4, 0, 0)).toBe(23 * H);
});

test('exactly ON the anchor waits a full day, never zero', () => {
  // A zero wait re-fires immediately and spins a destructive sweep in a loop.
  expect(msUntilNextRun(AT('2026-08-09T04:00:00Z'), 4, 0, 0)).toBe(24 * H);
});

test('jitter stays within [0, jitterMs)', () => {
  const base = msUntilNextRun(AT('2026-08-09T01:00:00Z'), 4, 0, 0);
  expect(msUntilNextRun(AT('2026-08-09T01:00:00Z'), 4, 30 * 60_000, 0)).toBe(base);
  expect(msUntilNextRun(AT('2026-08-09T01:00:00Z'), 4, 30 * 60_000, 0.999))
    .toBeLessThan(base + 30 * 60_000);
});

test('THE REGRESSION: a restart cannot schedule the next sweep', () => {
  // Boot-relative scheduling is what made one bug an hourly outage — a sweep
  // that OOM-killed the CP armed its own successor 15 minutes into the restart.
  // Anchored to a wall clock, restarts minutes apart converge on ONE instant,
  // so crashing cannot bring the next sweep closer.
  const anchor = AT('2026-08-10T04:00:00Z');
  for (const boot of ['2026-08-09T04:30:00Z', '2026-08-09T12:00:00Z', '2026-08-09T23:59:00Z']) {
    expect(AT(boot) + msUntilNextRun(AT(boot), 4, 0, 0)).toBe(anchor);
  }
});

// ── quarantineChunk ─────────────────────────────────────────────────────────

/** Minimal stand-in for Bun's S3Client, recording what was touched. */
function fakeClient(opts: {
  trashStat?: { size: number; etag?: string } | null;
  landed?: { size: number; etag?: string };
}) {
  const calls = { arrayBuffer: 0, write: 0, deleted: [] as string[] };
  let statCount = 0;
  return {
    calls,
    file(key: string) {
      return {
        stat: async () => {
          if (key.includes('chunks-trash')) {
            statCount++;
            // First stat = "is it already there"; later = "what landed".
            if (statCount === 1) {
              if (opts.trashStat === undefined || opts.trashStat === null) throw new Error('404');
              return opts.trashStat;
            }
            return opts.landed ?? { size: 0 };
          }
          return { size: 0 };
        },
        arrayBuffer: async () => { calls.arrayBuffer++; return new ArrayBuffer(1); },
        write: async () => { calls.write++; },
      };
    },
    delete: async (key: string) => { calls.deleted.push(key); },
  };
}

const okCopy = (etag: string): CopyFn => async () => ({ etag });

test('THE REGRESSION: the chunk is never read into this process', () => {
  // If arrayBuffer() is ever called again, the OOM comes back.
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"e1"' } });
  __setCopyImpl(okCopy('&#34;e1&#34;'));
  return quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG).then((ok) => {
    expect(ok).toBe(true);
    expect(c.calls.arrayBuffer).toBe(0);
    expect(c.calls.write).toBe(0);
    expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
  });
});

test('a short copy leaves the source in place', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 999, etag: '"e1"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('an ETag that does not match what landed leaves the source in place', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 1048576, etag: '"different"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('a copy that throws leaves the source in place', async () => {
  const c = fakeClient({ trashStat: null, landed: { size: 1048576 } });
  __setCopyImpl(async () => { throw new Error('CopyObject 200 with no CopyObjectResult'); });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(false);
  expect(c.calls.deleted).toEqual([]);
});

test('already quarantined at the right size: no copy, source dropped', async () => {
  // Idempotent — a previous run got as far as the copy and died before the
  // delete. Re-copying would be wasted work against a per-bucket throttle.
  const c = fakeClient({ trashStat: { size: 1048576, etag: '"e1"' } });
  let copies = 0;
  __setCopyImpl(async () => { copies++; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(true);
  expect(copies).toBe(0);
  expect(c.calls.arrayBuffer).toBe(0);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});

test('a wrong-sized object already in trash is re-copied, not trusted', async () => {
  const c = fakeClient({ trashStat: { size: 12 }, landed: { size: 1048576, etag: '"e1"' } });
  let copies = 0;
  __setCopyImpl(async () => { copies++; return { etag: '"e1"' }; });
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 1048576, 'p/chunks-trash/', CFG)).toBe(true);
  expect(copies).toBe(1);
});

test('an unknown LIST size skips the size check but still copies', async () => {
  // size <= 0 means LIST gave us nothing to compare against; the copy still has
  // to happen and the source must still only go after it lands.
  const c = fakeClient({ trashStat: null, landed: { size: 4242, etag: '"e1"' } });
  __setCopyImpl(okCopy('"e1"'));
  expect(await quarantineChunk(c as any, 'p/chunks/ab/x', 0, 'p/chunks-trash/', CFG)).toBe(true);
  expect(c.calls.arrayBuffer).toBe(0);
  expect(c.calls.deleted).toEqual(['p/chunks/ab/x']);
});
