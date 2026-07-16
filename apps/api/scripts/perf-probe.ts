#!/usr/bin/env bun
// perf-probe.ts — dependency-free latency probe for the control plane.
//
// Fires N requests (bounded concurrency) at a set of cheap, side-effect-free
// endpoints on an already-running CP and reports p50/p95/p99 wall latency per
// endpoint. It is deliberately tiny: fetch + performance.now(), no deps, so it
// can run in CI immediately after `bun install` with nothing else provisioned.
//
// Two roles:
//   measure  (default) — probe PERF_URL, print a table, optionally write the
//                        raw results to PERF_OUT.
//   baseline (--write-baseline) — same, but also write the measured p50/p95/p99
//                        to PERF_BASELINE as a fresh baseline file.
//   compare  (--compare) — after measuring, diff against the committed baseline
//                        and exit non-zero ONLY on a real regression (see the
//                        guard rules below). A baseline whose "source" is
//                        "local" is treated as advisory — it never fails CI.
//
// Regression guard (per endpoint): fail iff
//     measured.p95 > baseline.p95 * REGRESS_FACTOR   (default 2x)
//   AND measured.p95 > REGRESS_FLOOR_MS              (default 20ms)
// CI runners are noisy; a 2x-AND-over-floor gate keeps this advisory. The hard
// signal in the nightly is that the CP booted against a fresh DB at all — the
// probe only runs once /health is answering.
//
// Env / flags:
//   PERF_URL          base URL to probe          (default http://localhost:3111)
//   PERF_N            total requests per endpoint (default 2000)
//   PERF_CONCURRENCY  in-flight cap              (default 20)
//   PERF_WARMUP       warmup requests per endpoint (default 100, not counted)
//   PERF_BASELINE     path to baseline JSON      (default apps/api/perf-baseline.json)
//   PERF_OUT          write raw results JSON here (optional)
//   REGRESS_FACTOR / REGRESS_FLOOR_MS  guard knobs
//   flags: --write-baseline, --compare

const args = new Set(process.argv.slice(2));
const BASE = process.env.PERF_URL ?? 'http://localhost:3111';
const N = Number(process.env.PERF_N ?? 2000);
const CONCURRENCY = Number(process.env.PERF_CONCURRENCY ?? 20);
const WARMUP = Number(process.env.PERF_WARMUP ?? 100);
const BASELINE_PATH = process.env.PERF_BASELINE ?? new URL('../perf-baseline.json', import.meta.url).pathname;
const OUT_PATH = process.env.PERF_OUT;
const REGRESS_FACTOR = Number(process.env.REGRESS_FACTOR ?? 2);
const REGRESS_FLOOR_MS = Number(process.env.REGRESS_FLOOR_MS ?? 20);

// Endpoints: cheap and read-only. `/` 307-redirects; probe raw (manual) so we
// measure the CP's own response, not the redirect target. Any 2xx/3xx counts.
const ENDPOINTS = [
  { name: '/health', path: '/health' },
  { name: '/', path: '/' },
];

type Stat = { name: string; count: number; errors: number; p50: number; p95: number; p99: number; min: number; max: number; mean: number; rps: number };

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function once(path: string): Promise<{ ok: boolean; ms: number }> {
  const t0 = performance.now();
  try {
    const res = await fetch(BASE + path, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    // Drain body so the connection can be reused / closed cleanly.
    await res.arrayBuffer().catch(() => {});
    const ms = performance.now() - t0;
    const ok = res.status < 500; // 2xx/3xx/4xx are "the CP answered"; only 5xx/throw is a fail.
    return { ok, ms };
  } catch {
    return { ok: false, ms: performance.now() - t0 };
  }
}

async function drive(path: string, total: number, concurrency: number): Promise<{ samples: number[]; errors: number; wallMs: number }> {
  const samples: number[] = [];
  let errors = 0;
  let issued = 0;
  const wall0 = performance.now();
  async function worker() {
    while (issued < total) {
      issued++;
      const r = await once(path);
      if (r.ok) samples.push(r.ms);
      else errors++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  return { samples, errors, wallMs: performance.now() - wall0 };
}

async function measure(name: string, path: string): Promise<Stat> {
  await drive(path, WARMUP, CONCURRENCY); // warmup — discarded
  const { samples, errors, wallMs } = await drive(path, N, CONCURRENCY);
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    name,
    count: sorted.length,
    errors,
    p50: +pct(sorted, 50).toFixed(2),
    p95: +pct(sorted, 95).toFixed(2),
    p99: +pct(sorted, 99).toFixed(2),
    min: +(sorted[0] ?? 0).toFixed(2),
    max: +(sorted[sorted.length - 1] ?? 0).toFixed(2),
    mean: +(sorted.length ? sum / sorted.length : 0).toFixed(2),
    rps: +(sorted.length / (wallMs / 1000)).toFixed(1),
  };
}

function printTable(stats: Stat[]) {
  const cols = ['endpoint', 'count', 'err', 'p50', 'p95', 'p99', 'min', 'max', 'mean', 'rps'];
  const rows = stats.map((s) => [s.name, `${s.count}`, `${s.errors}`, `${s.p50}`, `${s.p95}`, `${s.p99}`, `${s.min}`, `${s.max}`, `${s.mean}`, `${s.rps}`]);
  const widths = cols.map((c, i) => Math.max(c.length, ...rows.map((r) => r[i].length)));
  const fmt = (r: string[]) => r.map((v, i) => v.padEnd(widths[i])).join('  ');
  console.log(fmt(cols));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(fmt(r));
}

async function main() {
  console.log(`perf-probe: ${N} reqs/endpoint, concurrency ${CONCURRENCY}, warmup ${WARMUP} -> ${BASE}`);
  const stats: Stat[] = [];
  for (const e of ENDPOINTS) stats.push(await measure(e.name, e.path));
  console.log('');
  printTable(stats);

  // Liveness is NOT advisory: an endpoint where every request errored means
  // the server died or broke after its first /health 200 — the perf numbers
  // are meaningless and the job must go red, regardless of baseline source.
  const dead = stats.filter((s) => s.count === 0);
  if (dead.length > 0) {
    console.error(`\nFAIL: ${dead.map((s) => s.name).join(', ')}: zero successful requests — the server is not actually serving.`);
    process.exit(1);
  }

  const result = {
    source: 'ci',
    measured_at: new Date().toISOString(),
    url: BASE,
    n: N,
    concurrency: CONCURRENCY,
    endpoints: Object.fromEntries(stats.map((s) => [s.name, { p50: s.p50, p95: s.p95, p99: s.p99, mean: s.mean, rps: s.rps }])),
  };

  if (OUT_PATH) {
    await Bun.write(OUT_PATH, JSON.stringify(result, null, 2) + '\n');
    console.log(`\nwrote results -> ${OUT_PATH}`);
  }

  if (args.has('--write-baseline')) {
    const baseline = { ...result, source: 'local', note: 'Measured locally; CI should regenerate on a runner. source:"local" => advisory-only, never fails the job.' };
    await Bun.write(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
    console.log(`\nwrote baseline -> ${BASELINE_PATH}`);
    return;
  }

  if (args.has('--compare')) {
    let baseline: any;
    try {
      baseline = JSON.parse(await Bun.file(BASELINE_PATH).text());
    } catch {
      console.log(`\nno baseline at ${BASELINE_PATH} — skipping comparison (advisory).`);
      return;
    }
    const advisory = baseline.source === 'local';
    console.log(`\ncompare vs baseline (source=${baseline.source}${advisory ? ', ADVISORY' : ''}, factor=${REGRESS_FACTOR}x, floor=${REGRESS_FLOOR_MS}ms):`);
    let regressed = false;
    for (const s of stats) {
      const b = baseline.endpoints?.[s.name];
      if (!b) {
        console.log(`  ${s.name}: no baseline entry — skipped`);
        continue;
      }
      const overFactor = s.p95 > b.p95 * REGRESS_FACTOR;
      const overFloor = s.p95 > REGRESS_FLOOR_MS;
      const bad = overFactor && overFloor;
      console.log(`  ${s.name}: p95 ${s.p95}ms vs baseline ${b.p95}ms  ${bad ? 'REGRESSION' : 'ok'}`);
      if (bad) regressed = true;
    }
    if (regressed && !advisory) {
      console.error('\nperf regression detected (p95 > 2x baseline AND > floor). failing.');
      process.exit(1);
    }
    if (regressed && advisory) console.log('\nregression flagged but baseline is advisory (source:local) — not failing.');
  }
}

main().catch((e) => {
  console.error('perf-probe fatal:', e);
  process.exit(1);
});
