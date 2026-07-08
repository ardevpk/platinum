// Mirror the repo's docs/ into content/docs/ for the docs site build.
//
// Replaces an `rsync -a --delete --delete-excluded --exclude-from=…` call:
// Vercel's build image has no rsync, so the deploy failed at `sync:docs`
// (exit 127, "rsync: command not found"). This uses only Node's fs, so it
// runs anywhere bun/node runs.
//
// Behaviour parity with the old rsync flags:
//   -a                 → recursive copy
//   --delete           → remove dest files that no longer exist in source
//   --delete-excluded  → also remove dest files that match the exclude list
//   --exclude-from     → docs-site-exclude.txt (basename patterns)
import { readFileSync, mkdirSync, copyFileSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..'); // apps/web
const SRC = join(webRoot, '..', '..', 'docs'); // repo docs/
const DEST = join(webRoot, 'content', 'docs');
const EXCLUDE_FILE = join(webRoot, 'docs-site-exclude.txt');

// Exclude list: one basename per line, '#' comments and blanks ignored.
const excluded = new Set(
  readFileSync(EXCLUDE_FILE, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#')),
);
const isExcluded = (relPath) => excluded.has(relPath) || excluded.has(relPath.split('/').pop());

function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...walk(abs, base));
    else out.push(relative(base, abs));
  }
  return out;
}

const srcFiles = walk(SRC).filter((rel) => !isExcluded(rel));
const wanted = new Set(srcFiles);

// Copy wanted source files into dest.
mkdirSync(DEST, { recursive: true });
for (const rel of srcFiles) {
  const to = join(DEST, rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(SRC, rel), to);
}

// Delete dest files that aren't wanted (gone from source, or now excluded).
if (existsSync(DEST)) {
  for (const rel of walk(DEST)) {
    if (!wanted.has(rel)) rmSync(join(DEST, rel));
  }
  // Prune now-empty directories, deepest first.
  const dirs = walk(DEST)
    .map((rel) => dirname(join(DEST, rel)))
    .filter((d) => d !== DEST);
  for (const d of [...new Set(dirs)].sort((a, b) => b.length - a.length)) {
    try {
      if (readdirSync(d).length === 0) rmSync(d, { recursive: true });
    } catch {}
  }
}

console.log(`[sync:docs] ${srcFiles.length} files → content/docs (excluded ${excluded.size})`);
