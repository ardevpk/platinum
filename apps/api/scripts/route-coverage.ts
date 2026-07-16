// Route-coverage checker — does every (method, path) in the committed spec
// appear somewhere in the test/verification surface?
//
// The spec is apps/api/openapi.json (all routes; openapi.codegen.json is only
// the SDK overlay — not used here). The surface is every place a route can be
// exercised: colocated bun tests, verify/ e2e scripts (shell + ts), and the
// SDK test suites. Matching is deliberately conservative: a route counts as
// covered only when its full path appears with params as concrete values or
// interpolations (`$SBX`, `${id}`, `{sid}`) AND the method is visible nearby
// (same line, else ±2 lines; bare paths default to GET — curl/fetch default).
// False "uncovered" is acceptable noise for a warning job; false "covered" is
// what this tries hardest to avoid.
//
//   bun apps/api/scripts/route-coverage.ts [--out report.json]
//   MIN_ROUTE_COVERAGE=40 bun … # exit 1 below threshold (default 0 = report-only)

const ROOT = new URL('../../../', import.meta.url).pathname;
const SPEC = new URL('../openapi.json', import.meta.url).pathname;

const SURFACE_GLOBS = [
  'apps/api/src/**/*.test.ts',
  'apps/api/scripts/*.test.ts',
  'verify/**',
  'packages/sdk-ts/test/**',
  'packages/sdk-py/tests/**',
  'packages/sdk-py/test_e2e.py',
];
// verify/** sweeps a directory, so gate on text extensions (skips __pycache__).
const TEXT_EXT = /\.(sh|bash|ts|tsx|js|mjs|py)$/;

const outFlag = process.argv.indexOf('--out');
const outPath = outFlag !== -1 ? process.argv[outFlag + 1] : undefined;
const minCoverage = Number(process.env.MIN_ROUTE_COVERAGE ?? 0) || 0;

// ---- routes from the spec -------------------------------------------------

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const spec = await Bun.file(SPEC).json();
const routes: { method: string; path: string }[] = [];
for (const [path, ops] of Object.entries(spec.paths as Record<string, Record<string, unknown>>)) {
  for (const m of Object.keys(ops)) if (HTTP_METHODS.includes(m)) routes.push({ method: m, path });
}

// ---- path → regex ----------------------------------------------------------

// A {param} segment in real code is a concrete value (`sbx_404`), a shell var
// (`$SBX`), or an interpolation (`${id}` / f-string `{sid}`). One segment only
// — no `/` — so `/v1/sandboxes/{id}` can never swallow `…/$SBX/exec`.
const PARAM_SEG = String.raw`(?:\$\{[^}]+\}|[^/'"\`\s?#()<>]+)`;
// The path must END here: next char is a quote/space/query/etc., never `/`,
// so a route never matches as a prefix of a longer route.
const TERMINATOR = String.raw`(?=['"\`\s?#(),;\\]|$)`;

function routeRegex(path: string): RegExp {
  if (path === '/') return /['"`]\/['"`]/; // bare `/` would match any URL — require a quoted exact
  const segs = path.split('/').map((s) =>
    /^\{.+\}$/.test(s) ? PARAM_SEG : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  );
  return new RegExp(segs.join('/') + TERMINATOR);
}

// Method evidence: uppercase token (`-X POST`, `method: 'POST'`, `req.method
// == "POST"`) or a lowercase call (`.post(`). Lowercase bare words are too
// noisy (`delete` keyword, `get` prose) — never matched alone.
const methodRe = new Map(
  HTTP_METHODS.map((m) => [m, new RegExp(String.raw`\b${m.toUpperCase()}\b|\.${m}\(`)]),
);

function methodsNear(lines: string[], i: number, candidates: string[]): string[] {
  const onLine = candidates.filter((m) => methodRe.get(m)!.test(lines[i]));
  if (onLine.length) return onLine;
  const win = lines.slice(Math.max(0, i - 2), i + 3).join('\n');
  const near = candidates.filter((m) => methodRe.get(m)!.test(win));
  if (near.length) return near;
  // No method in sight → it's a default-GET call (curl without -X, bare fetch).
  return candidates.includes('get') ? ['get'] : [];
}

// ---- scan the surface -------------------------------------------------------

// Bun.Glob braces don't expand alternates containing `/` — scan each glob.
const fileSet = new Set<string>();
for (const g of SURFACE_GLOBS) {
  for await (const f of new Bun.Glob(g).scan({ cwd: ROOT, onlyFiles: true })) {
    if (TEXT_EXT.test(f)) fileSet.add(f);
  }
}
const files = [...fileSet].sort();

type Evidence = { file: string; line: number };
const byPath = new Map<string, { method: string; path: string; evidence: Evidence[] }[]>();
for (const r of routes) {
  const list = byPath.get(r.path) ?? [];
  list.push({ ...r, evidence: [] });
  byPath.set(r.path, list);
}
const compiled = [...byPath.entries()].map(([path, ops]) => ({ path, ops, re: routeRegex(path) }));

for (const file of files) {
  const lines = (await Bun.file(`${ROOT}${file}`).text()).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('/')) continue;
    for (const { ops, re } of compiled) {
      if (!re.test(lines[i])) continue;
      const hit = methodsNear(lines, i, ops.map((o) => o.method));
      for (const op of ops) {
        // one evidence entry per file (max 3) — keeps the report diverse
        // instead of 3 hits from whichever file sorts first
        if (!hit.includes(op.method)) continue;
        if (op.evidence.length < 3 && !op.evidence.some((e) => e.file === file)) {
          op.evidence.push({ file, line: i + 1 });
        }
      }
    }
  }
}

// ---- report -----------------------------------------------------------------

const all = compiled.flatMap((c) => c.ops);
const covered = all.filter((o) => o.evidence.length > 0);
const uncovered = all
  .filter((o) => o.evidence.length === 0)
  .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
const pct = all.length ? (covered.length / all.length) * 100 : 100;

if (uncovered.length) {
  console.log(`Uncovered routes (${uncovered.length}):\n`);
  const w = Math.max(...uncovered.map((o) => o.method.length));
  for (const o of uncovered) console.log(`  ${o.method.toUpperCase().padEnd(w + 1)} ${o.path}`);
  console.log('');
}
console.log(`route coverage: ${covered.length}/${all.length} (${pct.toFixed(1)}%) across ${files.length} surface files`);

if (outPath) {
  const report = {
    generated_at: new Date().toISOString(),
    total: all.length,
    covered: covered.length,
    coverage_pct: Number(pct.toFixed(1)),
    threshold: minCoverage,
    uncovered: uncovered.map((o) => ({ method: o.method, path: o.path })),
    routes: all
      .map((o) => ({ method: o.method, path: o.path, covered: o.evidence.length > 0, evidence: o.evidence }))
      .sort((a, b) => Number(a.covered) - Number(b.covered) || a.path.localeCompare(b.path)),
  };
  await Bun.write(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`report → ${outPath}`);
}

if (pct < minCoverage) {
  console.error(`::error::route coverage ${pct.toFixed(1)}% is below MIN_ROUTE_COVERAGE=${minCoverage}`);
  process.exit(1);
}
