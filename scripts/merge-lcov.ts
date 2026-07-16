// Merge per-file lcov.info reports (bun test --coverage-reporter=lcov) into
// one report and compute total line coverage. Used by quality.yml's
// api-coverage job, which runs the apps/api suite one-bun-process-per-file
// (mock.module isolation) and so gets one lcov.info per test file.
//
//   bun scripts/merge-lcov.ts --out merged.info --summary summary.md <lcov.info...>
//
// Merging keys on the SF: path (bun emits cwd-relative paths, stable across
// runs) and sums DA hit counts per line — same semantics as `lcov -a`. Line
// coverage % = lines with hits > 0 / lines instrumented. Exits non-zero if
// total coverage < MIN_COVERAGE (env, default 0).

import { readFileSync, writeFileSync } from "fs";

const args = process.argv.slice(2);
let outPath = "merged.info";
let summaryPath = "";
let allSourcesDir = "";
const inputs: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") outPath = args[++i];
  else if (args[i] === "--summary") summaryPath = args[++i];
  else if (args[i] === "--all-sources") allSourcesDir = args[++i];
  else inputs.push(args[i]);
}
if (inputs.length === 0) {
  console.error("usage: bun scripts/merge-lcov.ts [--out f] [--summary f] <lcov.info...>");
  process.exit(2);
}

// file -> line -> summed hits
const cov = new Map<string, Map<number, number>>();
for (const path of inputs) {
  let sf = "";
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      sf = line.slice(3);
      if (!cov.has(sf)) cov.set(sf, new Map());
    } else if (line.startsWith("DA:") && sf) {
      const [ln, hits] = line.slice(3).split(","); // DA:<line>,<hits>[,checksum]
      const m = cov.get(sf)!;
      m.set(Number(ln), (m.get(Number(ln)) ?? 0) + Number(hits));
    } else if (line === "end_of_record") {
      sf = "";
    }
  }
}

// Merged lcov + per-file stats.
const files = [...cov.keys()].sort();
let out = "";
let totalLF = 0;
let totalLH = 0;
const perFile: { file: string; lf: number; lh: number; pct: number }[] = [];
for (const file of files) {
  const lines = cov.get(file)!;
  const lf = lines.size;
  const lh = [...lines.values()].filter((h) => h > 0).length;
  totalLF += lf;
  totalLH += lh;
  if (lf > 0) perFile.push({ file, lf, lh, pct: (100 * lh) / lf });
  out += `TN:\nSF:${file}\n`;
  for (const ln of [...lines.keys()].sort((a, b) => a - b)) out += `DA:${ln},${lines.get(ln)}\n`;
  out += `LF:${lf}\nLH:${lh}\nend_of_record\n`;
}
writeFileSync(outPath, out);

const totalPct = totalLF > 0 ? (100 * totalLH) / totalLF : 0;
const least = [...perFile].sort((a, b) => a.pct - b.pct).slice(0, 10);
const fmt = (p: number) => p.toFixed(1) + "%";

// Honesty check: per-file `bun test --coverage` only instruments files the
// test IMPORTS, so sources imported by no test are absent from the
// denominator and the total % reads optimistic. We can't fake their line
// counts without instrumenting, but we can and do report how many src files
// the number silently excludes.
let unimported: string[] = [];
if (allSourcesDir) {
  const glob = new Bun.Glob("**/*.ts");
  const seen = new Set(files.map((f) => f.replace(/^\.\//, "")));
  for (const rel of glob.scanSync({ cwd: allSourcesDir })) {
    if (rel.endsWith(".test.ts") || rel.endsWith(".d.ts")) continue;
    const key = `${allSourcesDir.replace(/\/$/, "")}/${rel}`;
    if (!seen.has(key)) unimported.push(key);
  }
  unimported.sort();
}

console.log(`merged ${inputs.length} lcov reports, ${files.length} source files`);
console.log(`total line coverage: ${fmt(totalPct)} (${totalLH}/${totalLF} lines)`);
if (allSourcesDir)
  console.log(
    `NOTE: ${unimported.length} source file(s) under ${allSourcesDir} are imported by no test and excluded from the % above`,
  );
console.log("least-covered files:");
for (const f of least) console.log(`  ${fmt(f.pct).padStart(6)}  ${f.lh}/${f.lf}  ${f.file}`);

if (summaryPath) {
  const rows = least.map((f) => `| \`${f.file}\` | ${fmt(f.pct)} | ${f.lh}/${f.lf} |`).join("\n");
  writeFileSync(
    summaryPath,
    `<!-- pt-ci-coverage -->\n## apps/api coverage: ${fmt(totalPct)}\n\n` +
      `${totalLH}/${totalLF} lines across ${files.length} source files ` +
      `(${inputs.length} per-file test runs, warning-only).` +
      (allSourcesDir
        ? ` ${unimported.length} source file(s) are imported by no test and excluded from this number.`
        : "") +
      `\n\n| least-covered file | line % | lines |\n|---|---|---|\n${rows}\n`,
  );
}

const min = Number(process.env.MIN_COVERAGE ?? "0");
if (Number.isNaN(min)) {
  // A fat-fingered MIN_COVERAGE ('80%', 'eighty') must not silently disable
  // the gate: NaN comparisons are all false, so totalPct < NaN never fails.
  console.error(`FAIL: MIN_COVERAGE=${JSON.stringify(process.env.MIN_COVERAGE)} is not a number`);
  process.exit(2);
}
if (totalPct < min) {
  console.error(`FAIL: total line coverage ${fmt(totalPct)} < MIN_COVERAGE ${min}%`);
  process.exit(1);
}
