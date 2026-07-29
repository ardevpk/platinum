// Shared command plumbing: the global flag set spread into every leaf command,
// a ctx-resolving `handler` wrapper, uniform error rendering, a tiny dependency-
// free spinner, and readline prompts.
import { createInterface } from 'node:readline';
import { CliError, resolveCtx, pickGlobalFrom, type Ctx } from './context';
import { ApiError } from './client';
import { paint } from './output';

// citty arg definitions shared by all commands (spread with ...GLOBAL_ARGS).
export const GLOBAL_ARGS = {
  profile: { type: 'string', description: 'Named profile to use' },
  'api-url': { type: 'string', description: 'Override the API base URL' },
  output: { type: 'string', alias: 'o', description: 'Output: table | json | yaml' },
  quiet: { type: 'boolean', alias: 'q', description: 'Minimal output' },
  'no-input': { type: 'boolean', description: 'Never prompt (CI)' },
  debug: { type: 'boolean', description: 'Log HTTP to stderr' },
} as const;

export function fail(e: unknown): never {
  if (e instanceof CliError) {
    process.stderr.write(paint.red('✗ ') + e.message + '\n');
    if (e.hint) process.stderr.write('  ' + paint.dim('→ ' + e.hint) + '\n');
  } else if (e instanceof ApiError) {
    // A feature-gated namespace 404s wholesale when the feature is off — turn
    // that into a clear message instead of a bare "no such route".
    const gated = e.status === 404 && /no such route/i.test(e.message) && /^\/v1\/(volumes|apps)\b/.exec(e.path || '');
    if (gated) {
      process.stderr.write(paint.red('✗ ') + `the ${gated[1]} feature isn't enabled for this organization\n`);
      process.stderr.write('  ' + paint.dim('→ enable it in the dashboard (it can be gated per-org), then retry — the CLI reflects it live') + '\n');
      process.exit(1);
    }
    process.stderr.write(paint.red(`✗ (${e.status}) `) + e.message + (e.code ? ' ' + paint.dim(`[${e.code}]`) : '') + '\n');
  } else {
    process.stderr.write(paint.red('✗ ') + ((e as any)?.message ?? String(e)) + '\n');
  }
  process.exit(1);
}

// Wrap a command body: resolve the run context (auth optional) + funnel every
// throw through fail() so errors are consistent + exit non-zero.
export function handler(
  fn: (ctx: Ctx, args: any) => unknown | Promise<unknown>,
  opts: { auth?: boolean } = {},
) {
  return async (c: { args: any }) => {
    try {
      const ctx = resolveCtx(pickGlobalFrom(c.args), opts.auth !== false);
      await fn(ctx, c.args);
    } catch (e) { fail(e); }
  };
}

// Minimal spinner (no dep). No-ops when stderr isn't a TTY so CI logs stay clean.
export function spinner(text: string) {
  if (!process.stderr.isTTY || process.env.NO_COLOR) {
    process.stderr.write(text + '…\n');
    return { update() {}, stop(_final?: string) {} };
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0, label = text;
  const iv = setInterval(() => process.stderr.write(`\r${paint.cyan(frames[i = (i + 1) % frames.length])} ${label} `), 80);
  return {
    update(s: string) { label = s; },
    stop(final?: string) { clearInterval(iv); process.stderr.write('\r\x1b[K' + (final ? final + '\n' : '')); },
  };
}

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await new Promise<string>((res) => rl.question(question, res))).trim(); }
  finally { rl.close(); }
}

// Prompt for a value WITHOUT echoing it. Raw-mode keypress reader rather than
// readline: readline echoes, and the usual workaround overrides a private node
// internal (`_writeToOutput`) that no runtime guarantees. Prompt and newline go
// to stderr so `pt … > file` never captures them.
export async function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
  process.stderr.write(question);
  let buf = '';
  return await new Promise<string>((resolve, reject) => {
    const finish = (fn: () => void) => {
      try { stdin.setRawMode?.(false); } catch { /* not a TTY any more */ }
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      fn();
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish(() => resolve(buf));
        if (ch === '\u0004') return finish(() => resolve(buf));                      // Ctrl-D
        if (ch === '\u0003') return finish(() => reject(new CliError('cancelled'))); // Ctrl-C
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }   // backspace
        if (ch < ' ') continue;                                                       // other control keys
        buf += ch;
      }
    };
    try { stdin.setRawMode?.(true); } catch { /* best effort */ }
    stdin.resume();
    stdin.on('data', onData);
  });
}

export async function confirm(question: string, def = false): Promise<boolean> {
  const a = (await ask(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
  return a === '' ? def : a === 'y' || a === 'yes';
}

// non-error status line to stderr, silenced by --quiet
export function note(ctx: Ctx, msg: string): void {
  if (!ctx.quiet) process.stderr.write(msg + '\n');
}
