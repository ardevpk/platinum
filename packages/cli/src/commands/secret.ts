// `pt secret` — org secrets: a credential a sandbox can spend but never holds.
//
// The value is stored once and is never returned by any endpoint at any scope.
// The host's egress proxy writes it into the request headers you name, over
// HTTPS only, for the exact hostnames you allow. There is no env var and no
// placeholder inside the guest.
//
// THE ALLOWLIST IS THE SECURITY BOUNDARY. A sandbox can spend the credential
// against any host in `--allow`, and cannot read it — but a host it can both
// write to and read back from is equivalent to publishing the credential.
// Allow only hosts that consume the credential.
//
// These commands go through @platinum-dev/sdk rather than the CLI's raw HTTP
// client (the CLI bundles the SDK — see tsup.config.ts `noExternal`). The SDK
// projects every secrets response onto known metadata fields, so there is ONE
// implementation of "a value never comes back out", shared by both clients,
// and `pt secret` cannot print a credential even if something upstream started
// returning one. Raw response shapes are still reachable with `pt api`.
import { defineCommand } from 'citty';
import { readFileSync } from 'node:fs';
import { Platinum, PlatinumError } from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, promptHidden } from '../util';
import { CliError, type Ctx } from '../context';
import { ApiError } from '../client';
import { render, paint, type Column } from '../output';
import { VERSION } from '../version';

const COLS: Column[] = [
  { key: 'name' },
  { key: 'id' },
  { key: 'allow', get: (r) => (r.allow || []).join(',') || '-' },
  { key: 'headers', get: (r) => (r.headers || []).join(',') || '-' },
  { key: 'gen', get: (r) => r.current_gen ?? '-' },
  { key: 'on_echo', header: 'on echo', get: (r) => r.on_echo || 'block' },
  { key: 'created', get: (r) => (r.created_at ? String(r.created_at).slice(0, 10) : '-') },
];

const BINDING_COLS: Column[] = [
  { key: 'id' },
  { key: 'sandbox_id', header: 'sandbox' },
  { key: 'env_name', header: 'name' },
  { key: 'created', get: (r) => (r.created_at ? String(r.created_at).slice(0, 10) : '-') },
];

/** SDK client for this run context, tagged with the CLI's user-agent so these
 *  calls are still attributable server-side. */
function sdk(ctx: Ctx): Platinum {
  const tagged: typeof fetch = (url: any, init: any = {}) =>
    fetch(url, { ...init, headers: { ...(init.headers ?? {}), 'user-agent': `platinum-cli/${VERSION}` } });
  return new Platinum({ url: ctx.apiUrl, token: ctx.token, fetch: tagged });
}

/** Re-shape an HTTP failure from the SDK into the CLI's ApiError, so these
 *  commands print the same `✗ (403) message [code]` line as every other
 *  command. Client-side refusals (status 0 — e.g. a wildcard host) pass
 *  through untouched and print as a plain message. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PlatinumError && e.status > 0) {
      const body = e.body as { error?: string; message?: string } | undefined;
      throw new ApiError(e.status, String(body?.error ?? body?.message ?? e.message), e.code, e.body);
    }
    throw e;
  }
}

// ── the value never rides on the command line ───────────────────────────────
//
// There is deliberately no `--value` flag, and there never should be. A value
// passed as an argument lands in three places at once: the shell's history
// file, the process table (`ps` shows every argv to every user on the box for
// as long as the process runs), and the log of any CI system that echoes the
// command it ran. Each of those is a plaintext copy of a credential the whole
// feature exists to avoid handing out.
//
// So the value only ever arrives by a route that is private to this process: a
// hidden prompt when there is a TTY, or stdin when there is not. Both are
// scriptable — `printf %s "$TOKEN" | pt secret create …` works in CI.
//
// Typing `--value` anyway is refused loudly rather than ignored: whoever typed
// it needs to know the secret was NOT stored and that their shell history now
// holds it. The refusal never echoes the value back.
const VALUE_FLAGS = ['value', 'secret-value', 'secretValue', 'val'];

export function rejectValueFlag(args: Record<string, unknown>): void {
  const used = VALUE_FLAGS.find((f) => args[f] !== undefined);
  if (!used) return;
  throw new CliError(
    `--${used} is not a flag — a secret value must never be passed on the command line`,
    'it would be recorded in your shell history, in `ps`, and in CI logs. Pipe it instead: ' +
    'printf %s "$TOKEN" | pt secret create <name> --allow api.example.com --header authorization ' +
    '(or omit it and answer the hidden prompt). Scrub the value you just typed from your shell history.',
  );
}

/** Hidden prompt on a TTY, stdin otherwise. Never an argument. */
export async function readSecretValue(ctx: Ctx, label: string): Promise<string> {
  let value: string;
  if (process.stdin.isTTY) {
    if (ctx.noInput) {
      throw new CliError(
        'a secret value needs an interactive prompt or piped stdin',
        'pipe it: printf %s "$TOKEN" | pt secret ' + label,
      );
    }
    value = await promptHidden(paint.dim('value (not echoed): '));
  } else {
    // fd 0 = stdin. Strip ONE trailing newline (the one `echo` adds) and
    // nothing else — trailing whitespace can be part of a credential.
    value = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  }
  if (!value) {
    throw new CliError('the value is empty', 'pipe the credential on stdin, or type it at the prompt');
  }
  return value;
}

const csv = (v: unknown): string[] =>
  String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Exact hostnames only. The SDK and the API refuse wildcards too; refusing
 *  here names the real problem, with a hint, before anything is sent. A
 *  wildcard hands the holder every subdomain, including ones an attacker can
 *  register or write to. */
function assertExactHosts(allow: string[]): string[] {
  if (!allow.length) {
    throw new CliError('--allow must name at least one hostname',
      'a secret with no destination can never be spent, e.g. --allow api.stripe.com');
  }
  const bad = allow.find((h) => h.includes('*'));
  if (bad) {
    throw new CliError(`wildcard host "${bad}" is not allowed — list exact hostnames`,
      'a wildcard covers subdomains an attacker may control, which defeats the allowlist');
  }
  return allow;
}

const create = defineCommand({
  meta: { name: 'create', description: 'Store a secret. The value is read from a hidden prompt or stdin — never a flag.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Secret name (lowercase, starts with a letter)' },
    allow: { type: 'string', required: true, description: 'Comma-separated EXACT hostnames the value may be sent to (no wildcards)' },
    header: { type: 'string', required: true, description: 'Comma-separated request headers to write the value into' },
    description: { type: 'string', description: 'What this credential is for' },
    'on-echo': { type: 'string', description: 'block (default) | redact — if a response echoes the value' },
  },
  run: handler(async (ctx, args) => {
    rejectValueFlag(args);
    const allow = assertExactHosts(csv(args.allow));
    const headers = csv(args.header);
    if (!headers.length) {
      throw new CliError('--header must name at least one request header',
        'e.g. --header authorization — a secret with nowhere to land can never be spent');
    }
    const value = await readSecretValue(ctx, 'create');
    const r = await call(() => sdk(ctx).secrets.create({
      name: String(args.name), value, allow, headers,
      description: args.description ? String(args.description) : undefined,
      on_echo: args['on-echo'] ? (String(args['on-echo']) as 'block' | 'redact') : undefined,
    }));
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r, 'table');
    note(ctx, paint.dim('  stored — the value is never returned by any command. Bind it: ')
      + paint.cyan(`pt secret bind ${r.name} --sandbox <id> --env-name ${r.name.toUpperCase().replace(/-/g, '_')}`));
  }),
});

const list = defineCommand({
  meta: { name: 'list', description: 'List secrets (metadata only).' },
  args: {
    ...GLOBAL_ARGS,
    limit: { type: 'string', description: 'Page size (default 50, max 200)' },
    cursor: { type: 'string', description: 'Cursor from a previous page' },
  },
  run: handler(async (ctx, args) => {
    const page = await call(() => sdk(ctx).secrets.list({
      limit: args.limit ? Number(args.limit) : undefined,
      cursor: args.cursor ? String(args.cursor) : undefined,
    }));
    if (ctx.output !== 'table') return render(page, ctx.output);
    render(page.items, 'table', COLS);
    if (page.cursor) note(ctx, paint.dim('  more — next page: ') + paint.cyan(`pt secret list --cursor ${page.cursor}`));
  }),
});

const get = defineCommand({
  meta: { name: 'get', description: 'Show one secret and its live bindings.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Secret id (sec_…)' } },
  run: handler(async (ctx, args) => {
    const r = await call(() => sdk(ctx).secrets.get(String(args.id)));
    if (ctx.output !== 'table') return render(r, ctx.output);
    const { bindings, ...meta } = r;
    render(meta, 'table');
    if (bindings.length) {
      process.stdout.write('\n');
      render(bindings, 'table', BINDING_COLS);
    }
  }),
});

const rotate = defineCommand({
  meta: { name: 'rotate', description: 'Store a new value. Bound sandboxes pick it up without being recreated.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Secret id (sec_…)' } },
  run: handler(async (ctx, args) => {
    rejectValueFlag(args);
    const value = await readSecretValue(ctx, 'rotate');
    const r = await call(() => sdk(ctx).secrets.rotate(String(args.id), value));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` rotated ${r.name} to generation ${r.current_gen}`);
    note(ctx, paint.dim('  bindings are unchanged — every bound sandbox uses the new value on its next request'));
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a secret: revokes every binding and erases the stored value.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Secret id (sec_…)' } },
  run: handler(async (ctx, args) => {
    const r = await call(() => sdk(ctx).secrets.delete(String(args.id)));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` deleted ${r.name || args.id} — bindings revoked, stored value erased`);
  }),
});

const bind = defineCommand({
  meta: { name: 'bind', description: 'Let one sandbox spend one secret.' },
  args: {
    ...GLOBAL_ARGS,
    secret: { type: 'positional', required: true, description: 'Secret name or id' },
    sandbox: { type: 'string', required: true, description: 'Sandbox id' },
    'env-name': { type: 'string', required: true, description: 'Identity for this binding (uppercase, e.g. STRIPE)' },
  },
  run: handler(async (ctx, args) => {
    const r = await call(() => sdk(ctx).secrets.bind({
      sandbox_id: String(args.sandbox), secret: String(args.secret), env_name: String(args['env-name']),
    }));
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r, 'table');
    note(ctx, paint.dim('  the sandbox holds nothing — the proxy writes the value onto its outbound requests to the allowed hosts'));
  }),
});

const unbind = defineCommand({
  meta: { name: 'unbind', description: 'Revoke one binding.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Binding id (sb_…)' } },
  run: handler(async (ctx, args) => {
    const r = await call(() => sdk(ctx).secrets.unbind(String(args.id)));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` revoked ${r.id || args.id} — the host drops the credential on its next lease`);
  }),
});

export const secretCommand = defineCommand({
  meta: { name: 'secret', description: 'Manage org secrets the egress proxy spends on a sandbox’s behalf.' },
  subCommands: { create, list, ls: list, get, rotate, rm, delete: rm, bind, unbind },
});
