// Update notifier — the gh/update-notifier model. On each run we notify FROM a
// cached "latest" (instant), then refresh that cache at most once / 24h via the
// npm registry. The refresh is fire-and-forget with a 1.5s hard timeout so the
// command NEVER hangs on a slow network, and everything is fail-silent. Disable
// with PLATINUM_NO_UPDATE_NOTIFIER (also honours CI + non-TTY).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config';
import { VERSION } from './version';

const PKG = '@platinum-dev/cli';
const cacheFile = () => join(configDir(), 'update-check.json');
const DAY = 86_400_000;

function suppressed(): boolean {
  return !!(
    process.env.PLATINUM_NO_UPDATE_NOTIFIER ||
    process.env.NO_UPDATE_NOTIFIER ||
    process.env.CI ||
    !process.stderr.isTTY
  );
}

function newer(a: string, b: string): boolean {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
}

export function updateCheck(): void {
  if (suppressed()) return;
  let cache: { at?: number; latest?: string } = {};
  try { cache = JSON.parse(readFileSync(cacheFile(), 'utf8')); } catch { /* first run */ }

  // Notify synchronously from whatever we already know (never blocks).
  if (cache.latest && newer(cache.latest, VERSION)) {
    process.stderr.write(`\n  \x1b[2m↑ pt ${cache.latest} available (you have ${VERSION}) —\x1b[0m \x1b[36mnpm i -g ${PKG}\x1b[0m\n`);
  }

  // Refresh at most once/day, fire-and-forget, 1.5s cap, fully fail-silent.
  if (cache.at && Date.now() - cache.at < DAY) return;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1500);
  if (typeof (t as any).unref === 'function') (t as any).unref();
  fetch(`https://registry.npmjs.org/${PKG}/latest`, {
    signal: ctrl.signal,
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  })
    .then((r) => r.json())
    .then((j: any) => {
      clearTimeout(t);
      try { mkdirSync(configDir(), { recursive: true }); writeFileSync(cacheFile(), JSON.stringify({ at: Date.now(), latest: j?.version ?? cache.latest })); } catch { /* ignore */ }
    })
    .catch(() => clearTimeout(t));
}
