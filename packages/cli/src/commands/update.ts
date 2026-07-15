// `pt update` (alias `upgrade`) — actually install the latest CLI. The update
// NOTIFIER (src/update.ts) only tells you a newer version exists; this shells out
// to the package manager the CLI was installed with to apply it.
import { defineCommand } from 'citty';
import { spawnSync } from 'node:child_process';
import { GLOBAL_ARGS, handler, note, spinner } from '../util';
import { paint } from '../output';
import { CliError } from '../context';
import { VERSION } from '../version';

const PKG = '@platinum-dev/cli';

async function latestVersion(): Promise<string | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const r = await fetch(`https://registry.npmjs.org/${PKG}/latest`, {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      signal: ctrl.signal,
    });
    return ((await r.json()) as any)?.version ?? null;
  } catch { return null; }
  finally { clearTimeout(t); }
}

export const updateCommand = defineCommand({
  meta: { name: 'update', description: 'Update the CLI to the latest published version.' },
  args: {
    ...GLOBAL_ARGS,
    'dry-run': { type: 'boolean', description: 'Only check for a newer version; do not install' },
  },
  run: handler(async (ctx, args) => {
    const sp = spinner('checking for updates');
    const latest = await latestVersion();
    sp.stop();
    if (!latest) throw new CliError('could not reach the npm registry', `check your network, or update manually: npm i -g ${PKG}`);
    if (latest === VERSION) { note(ctx, paint.green('✓') + ` already on the latest version (${VERSION})`); return; }

    note(ctx, `pt ${paint.dim(VERSION)} → ${paint.cyan(latest)}`);
    if (args['dry-run']) { note(ctx, paint.dim('  dry-run — not installing. Run `pt update` to apply.')); return; }

    // Use bun if the CLI is running under bun, else npm — both do a global install.
    const [cmd, cmdArgs] = process.versions?.bun
      ? ['bun', ['add', '-g', `${PKG}@latest`]]
      : ['npm', ['i', '-g', `${PKG}@latest`]];
    const sp2 = spinner(`installing ${PKG}@${latest}`);
    const res = spawnSync(cmd, cmdArgs as string[], { stdio: 'pipe', encoding: 'utf8' });
    sp2.stop();
    if (res.status !== 0) {
      const tail = (res.stderr || '').trim().split('\n').pop();
      throw new CliError(`update failed (${cmd} exited ${res.status ?? '?'})`, tail || `run manually: ${cmd} ${(cmdArgs as string[]).join(' ')}`);
    }
    note(ctx, paint.green('✓') + ` updated to ${latest} — run \`pt --version\` to confirm`);
  }, { auth: false }),
});
