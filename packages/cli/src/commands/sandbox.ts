import { defineCommand } from 'citty';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { GLOBAL_ARGS, handler, spinner, note } from '../util';
import { render, paint, type Column } from '../output';
import { openUrl } from '../browser';
import { CliError, type Ctx } from '../context';

const AGE = (iso?: string) => {
  if (!iso) return '-';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};
const stateColor = (s: string) => s === 'running' ? paint.green(s) : /fail|error/.test(s) ? paint.red(s) : paint.yellow(s);

// Ready templates visible to the current key's org. Used to resolve a default
// (don't hardcode `pt-base` — templates are org-scoped, so it may not exist) and
// to show a real list when a template name is wrong.
async function readyTemplates(ctx: Ctx): Promise<any[]> {
  const r = await ctx.client.get('/v1/templates').catch(() => []);
  const rows = Array.isArray(r) ? r : (r?.rows ?? []);
  return rows.filter((t: any) => t.state === 'ready');
}

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || paint.dim('-') },
  { key: 'state', get: (r) => stateColor(String(r.state ?? '-')) },
  { key: 'template', get: (r) => r.templateName || r.template_name || r.template || '-' },
  { key: 'region', get: (r) => r.region || '-' },
  { key: 'age', header: 'age', get: (r) => AGE(r.createdAt || r.created_at) },
];

// Any *fail*/*error* state (failed, failed-start, error, boot-error…) or a
// delete is terminal — bail immediately instead of polling until the timeout.
const isDoomed = (s: string) => s === 'deleted' || /fail|error/i.test(String(s || ''));

// Poll a sandbox until it reaches `state` (or a terminal-failure state), or the
// deadline elapses. The killer feature for a sandbox CLI.
async function waitFor(ctx: Ctx, id: string, state: string, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  const sp = spinner(`waiting for ${id} → ${state}`);
  try {
    for (;;) {
      const sb = await ctx.client.get(`/v1/sandboxes/${id}`);
      if (sb.state === state) return sb;
      if (isDoomed(sb.state)) throw new CliError(`sandbox ${id} → ${sb.state}${sb.errorMessage ? `: ${sb.errorMessage}` : ''} (waiting for ${state})`, 'check `pt sandbox get` — the host may be unhealthy');
      if (Date.now() > deadline) throw new CliError(`timed out waiting for ${id} → ${state} (last: ${sb.state})`, 'raise --timeout, or check `pt sandbox get`');
      sp.update(`waiting for ${id} → ${state}  (now ${sb.state})`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally { sp.stop(); }
}

const list = defineCommand({
  meta: { name: 'list', description: 'List sandboxes.' },
  args: { ...GLOBAL_ARGS, state: { type: 'string', description: 'Filter by state (running, stopped, …)' }, limit: { type: 'string', description: 'Max rows (default 50)' } },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = { paginated: 'true', limit: args.limit || '50' };
    if (args.state) q.state = args.state;
    const r = await ctx.client.get('/v1/sandboxes', q);
    render(r.rows ?? r, ctx.output, COLS);
  }),
});

const get = defineCommand({
  meta: { name: 'get', description: 'Show one sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id' } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}`), ctx.output)),
});

const create = defineCommand({
  meta: { name: 'create', description: 'Create a sandbox (waits until running unless --no-wait).' },
  args: {
    ...GLOBAL_ARGS,
    template: { type: 'string', alias: 't', description: 'Template name or id (default: a ready template in your org)' },
    name: { type: 'string', description: 'Human name' },
    cpu: { type: 'string', description: 'vCPUs' },
    ram: { type: 'string', description: 'RAM in MB' },
    disk: { type: 'string', description: 'Disk in GB' },
    region: { type: 'string', description: 'Region' },
    env: { type: 'string', description: 'Env vars "K=V,K2=V2"' },
    'no-wait': { type: 'boolean', description: 'Return immediately, do not wait for running' },
    timeout: { type: 'string', description: 'Wait timeout seconds (default 120)' },
  },
  run: handler(async (ctx, args) => {
    // Resolve the template. No --template? Pick a real ready one from the org
    // (prefer pt-base if present, else the first) rather than assuming pt-base
    // exists — it's org-scoped and often doesn't.
    let template = args.template as string | undefined;
    if (!template) {
      const ready = await readyTemplates(ctx);
      if (!ready.length) throw new CliError('no ready templates in this org', 'build one with `pt template build <name> --image <image>`, or pass -t <template>');
      template = String((ready.find((t) => t.name === 'pt-base') ?? ready[0]).name);
      note(ctx, paint.dim(`using template ${paint.cyan(template)}  (no -t given; ${ready.length} ready)`));
    }
    const body: Record<string, unknown> = { template };
    if (args.name) body.name = args.name;
    if (args.cpu) body.cpu = Number(args.cpu);
    if (args.ram) body.ram_mb = Number(args.ram);
    if (args.disk) body.disk_gb = Number(args.disk);
    if (args.region || ctx.region) body.region = args.region || ctx.region;
    if (args.env) {
      const env: Record<string, string> = {};
      for (const kv of String(args.env).split(',')) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1); }
      body.envVars = env;
    }
    const sp = spinner('creating sandbox');
    let sb;
    try {
      sb = await ctx.client.post('/v1/sandboxes', body);
    } catch (e: any) {
      sp.stop();
      // If the template was the problem, show what actually exists in this org.
      if (/template/i.test(String(e?.message ?? e))) {
        const names = (await readyTemplates(ctx).catch(() => [])).map((t) => t.name);
        throw new CliError(`template "${template}" not usable: ${e?.message ?? e}`,
          names.length ? `available in this org: ${names.join(', ')}` : 'no ready templates — build one with `pt template build`');
      }
      throw e;
    }
    sp.stop();
    if (!args['no-wait'] && sb.state !== 'running') {
      sb = await waitFor(ctx, sb.id, 'running', Number(args.timeout || 120) * 1000);
    }
    note(ctx, paint.green('✓') + ` ${sb.id} ${stateColor(sb.state)}`);
    if (ctx.output === 'table' && ctx.quiet) return void process.stdout.write(sb.id + '\n');
    render(sb, ctx.output);
  }),
});

const exec = defineCommand({
  meta: { name: 'exec', description: 'Run a command inside a sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id' },
    command: { type: 'positional', required: true, description: 'Command to run (quote it)' },
  },
  run: handler(async (ctx, args) => {
    const raw = await ctx.client.post(`/v1/sandboxes/${args.id}/exec`, { cmd: ['sh', '-c', String(args.command)] });
    const r = raw?.result ?? raw ?? {};   // exec wraps its result: { result: { stdout, exit_code } }
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(typeof r.exit_code === 'number' ? r.exit_code : 0);
  }),
});

const waitCmd = defineCommand({
  meta: { name: 'wait', description: 'Block until a sandbox reaches a state.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, state: { type: 'string', description: 'Target state (default running)' }, timeout: { type: 'string', description: 'Seconds (default 120)' } },
  run: handler(async (ctx, args) => {
    const sb = await waitFor(ctx, String(args.id), (args.state as string) || 'running', Number(args.timeout || 120) * 1000);
    note(ctx, paint.green('✓') + ` ${sb.id} is ${sb.state}`);
  }),
});

const expose = defineCommand({
  meta: { name: 'expose', description: 'Expose a port and print its public URL.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, port: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/expose`, { port: Number(args.port) });
    if (ctx.output !== 'table') return render(r, ctx.output);
    process.stdout.write((r.url || '') + '\n');
  }),
});

// Find a public URL on a sandbox row, whatever the API happens to name the field.
function previewUrlOf(sb: any, port?: number): string | undefined {
  const ports: any[] = sb?.ports || sb?.exposedPorts || sb?.exposed_ports || [];
  if (port) { const m = ports.find((p) => Number(p.port ?? p.targetPort) === port); if (m?.url) return m.url; }
  if (ports[0]?.url) return ports[0].url;
  return sb?.previewUrl || sb?.preview_url || sb?.url || undefined;
}

const open = defineCommand({
  meta: { name: 'open', description: 'Open a sandbox port URL in the browser (exposes it if a port is given).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, port: { type: 'positional', required: false, description: 'Port to expose + open' } },
  run: handler(async (ctx, args) => {
    let url: string | undefined;
    if (args.port) {
      const r = await ctx.client.post(`/v1/sandboxes/${args.id}/expose`, { port: Number(args.port) });
      url = r.url;
    } else {
      url = previewUrlOf(await ctx.client.get(`/v1/sandboxes/${args.id}`));
    }
    if (!url) throw new CliError('no exposed URL on this sandbox', 'pass a port: `pt sandbox open <id> <port>`');
    note(ctx, paint.dim('opening ') + url);
    openUrl(url);
  }),
});

// ── files ────────────────────────────────────────────────────────────────
const REMOTE = /^([^:/]+):(.+)$/;   // <sandbox-id>:/path  (local paths never lead with "id:")
const readInput = (from?: string): Uint8Array =>
  new Uint8Array(from ? readFileSync(from) : readFileSync(0));   // fd 0 = stdin

const cp = defineCommand({
  meta: { name: 'cp', description: 'Copy a file to/from a sandbox: `pt sandbox cp ./f id:/path` or `id:/path ./f`.' },
  args: { ...GLOBAL_ARGS, src: { type: 'positional', required: true }, dst: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const src = String(args.src), dst = String(args.dst);
    const s = REMOTE.exec(src), d = REMOTE.exec(dst);
    if (s && d) throw new CliError('both paths are remote', 'one side must be local');
    if (!s && !d) throw new CliError('neither path is remote', 'use id:/path for the sandbox side');
    if (d) { // upload local → sandbox
      const [, id, path] = d;
      const bytes = new Uint8Array(readFileSync(src));
      await ctx.client.put(`/v1/sandboxes/${id}/files`, bytes, { path });
      note(ctx, paint.green('✓') + ` ${src} → ${id}:${path} (${bytes.byteLength} B)`);
    } else { // download sandbox → local
      const [, id, path] = s!;
      const buf = await ctx.client.getBuffer(`/v1/sandboxes/${id}/files`, { path });
      let out = dst;
      try { if (statSync(dst).isDirectory()) out = join(dst, basename(path)); } catch {}
      writeFileSync(out, buf);
      note(ctx, paint.green('✓') + ` ${id}:${path} → ${out} (${buf.byteLength} B)`);
    }
  }),
});

const fsLs = defineCommand({
  meta: { name: 'ls', description: 'List a directory in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: false, description: 'default /' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/sandboxes/${args.id}/files/list`, { path: args.path || '/' });
    const rows = r.entries || r.files || r;
    render(rows, ctx.output, [
      { key: 'name', get: (e) => (e.type === 'dir' || e.isDir ? paint.cyan((e.name || '') + '/') : e.name) },
      { key: 'size', get: (e) => e.size ?? '-' },
      { key: 'mode', get: (e) => (e.mode != null ? e.mode.toString(8) : '-') },
    ]);
  }),
});
const fsRead = defineCommand({
  meta: { name: 'read', description: 'Print a file from a sandbox to stdout.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const buf = await ctx.client.getBuffer(`/v1/sandboxes/${args.id}/files`, { path: args.path });
    process.stdout.write(buf);
  }),
});
const fsWrite = defineCommand({
  meta: { name: 'write', description: 'Write stdin (or --from file) to a file in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true }, from: { type: 'string', description: 'Local file to upload (default: stdin)' } },
  run: handler(async (ctx, args) => {
    await ctx.client.put(`/v1/sandboxes/${args.id}/files`, readInput(args.from as string | undefined), { path: args.path });
    note(ctx, paint.green('✓') + ` wrote ${args.path}`);
  }),
});
const fsRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a path in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true }, recursive: { type: 'boolean', alias: 'r', description: 'Recurse into directories' } },
  run: handler(async (ctx, args) => {
    await ctx.client.del(`/v1/sandboxes/${args.id}/files`, { path: args.path, recurse: args.recursive ? 'true' : undefined });
    note(ctx, paint.green('✓') + ` removed ${args.path}`);
  }),
});
const fsMkdir = defineCommand({
  meta: { name: 'mkdir', description: 'Create a directory (-p) in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    await ctx.client.post(`/v1/sandboxes/${args.id}/files/mkdir`, {}, { path: args.path });
    note(ctx, paint.green('✓') + ` mkdir ${args.path}`);
  }),
});
const fsStat = defineCommand({
  meta: { name: 'stat', description: 'Stat a path in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}/files/stat`, { path: args.path }), ctx.output)),
});
const fsCmd = defineCommand({
  meta: { name: 'fs', description: 'Browse + edit a sandbox filesystem (ls/read/write/rm/mkdir/stat).' },
  subCommands: { ls: fsLs, read: fsRead, write: fsWrite, rm: fsRm, mkdir: fsMkdir, stat: fsStat },
});

// ── snapshot / fork / clone ────────────────────────────────────────────────
const snapshot = defineCommand({
  meta: { name: 'snapshot', description: 'Snapshot a running sandbox (disk + memory).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'string', description: 'Snapshot name' } },
  run: handler(async (ctx, args) => {
    const sp = spinner('snapshotting');
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/snapshot`, args.name ? { name: args.name } : {}).finally(() => sp.stop());
    note(ctx, paint.green('✓') + ` snapshot ${r.snapshot_id || r.id || ''}`);
    render(r, ctx.output);
  }),
});
const snapshots = defineCommand({
  meta: { name: 'snapshots', description: 'List a sandbox\'s snapshots.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}/snapshots`), ctx.output)),
});
const fork = defineCommand({
  meta: { name: 'fork', description: 'Fork a running sandbox into a new one (snapshot + restore).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'string', description: 'Name for the fork' } },
  run: handler(async (ctx, args) => {
    const sp = spinner('forking');
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/fork`, args.name ? { name: args.name } : {}).finally(() => sp.stop());
    note(ctx, paint.green('✓') + ` forked → ${r.id || ''} ${r.state ? stateColor(r.state) : ''}`);
    render(r, ctx.output);
  }),
});
const clone = defineCommand({
  meta: { name: 'clone', description: 'Clone a sandbox from its latest (or a given) snapshot.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'string', description: 'Snapshot id (default: latest)' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/clone`, args.snapshot ? { snapshot_id: args.snapshot } : {});
    note(ctx, paint.green('✓') + ` cloned → ${r.id || ''}`);
    render(r, ctx.output);
  }),
});

// ── resize / lifecycle / metrics ──────────────────────────────────────────
const resize = defineCommand({
  meta: { name: 'resize', description: 'Resize a stopped sandbox (cpu / ram / disk).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, cpu: { type: 'string' }, ram: { type: 'string', description: 'RAM in MB' }, disk: { type: 'string', description: 'Disk in GB' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, number> = {};
    if (args.cpu) body.cpu = Number(args.cpu);
    if (args.ram) body.ram_mb = Number(args.ram);
    if (args.disk) body.disk_gb = Number(args.disk);
    if (!Object.keys(body).length) throw new CliError('nothing to resize', 'pass --cpu, --ram, and/or --disk');
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/resize`, body);
    note(ctx, paint.green('✓') + ` resized ${args.id}`);
    render(r, ctx.output);
  }),
});
const metrics = defineCommand({
  meta: { name: 'metrics', description: 'Show live CPU / memory / disk for a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}/metrics`), ctx.output)),
});

function lifecycle(name: string, verb: string, doneVerb = verb) {
  return defineCommand({
    meta: { name, description: `${name[0].toUpperCase() + name.slice(1)} a sandbox.` },
    args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
    run: handler(async (ctx, args) => {
      await ctx.client.post(`/v1/sandboxes/${args.id}/${verb}`, {});
      note(ctx, paint.green('✓') + ` ${doneVerb} ${args.id}`);
    }),
  });
}

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    await ctx.client.del(`/v1/sandboxes/${args.id}`);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

// POST /:id/egress-policy — lock down a running sandbox's outbound network.
// mode=allow → the CIDRs are the ONLY reachable destinations (allowlist);
// mode=deny  → the CIDRs are blocked, everything else allowed (denylist).
// Kill all egress: --mode allow --cidrs '' (empty allowlist).
const egress = defineCommand({
  meta: { name: 'egress', description: "Set a running sandbox's outbound network policy (allow/deny CIDRs)." },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    mode: { type: 'string', required: true, description: "'allow' (allowlist) or 'deny' (denylist)" },
    cidrs: { type: 'string', description: "Comma-separated CIDRs, e.g. 10.0.0.0/8,1.1.1.1/32 (empty = none)" },
  },
  run: handler(async (ctx, args) => {
    const mode = String(args.mode);
    if (mode !== 'allow' && mode !== 'deny') throw new CliError(`invalid mode '${mode}'`, 'use --mode allow or --mode deny');
    const cidrs = args.cidrs ? String(args.cidrs).split(',').map((s) => s.trim()).filter(Boolean) : [];
    render(await ctx.client.post(`/v1/sandboxes/${args.id}/egress-policy`, { mode, cidrs }), ctx.output);
  }),
});

// `pt sandbox ssh <id>` — an interactive shell in the box, over the same
// WebSocket PTY the dashboard terminal uses (GET /:id/terminal). Not the SSH
// protocol: no port 22, no keys, no networking exposure — it rides the CLI's
// existing auth token straight to the guest's PTY. Raw byte passthrough both
// ways (matches the dashboard client exactly), so Ctrl-C / arrows / tab reach
// the REMOTE shell; Ctrl-D or `exit` leaves. Piped stdin works for scripting.
const ssh = defineCommand({
  meta: { name: 'ssh', description: 'Open an interactive shell in a running sandbox (PTY, no keys needed).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id' } },
  run: handler(async (ctx, args) => {
    const id = String(args.id);

    // Preflight: a clean, actionable error beats a raw WS 409.
    let sb: any;
    try { sb = await ctx.client.get(`/v1/sandboxes/${id}`); }
    catch (e: any) { throw new CliError(e?.message || `sandbox ${id} not found`); }
    if (sb.state !== 'running') {
      throw new CliError(
        `sandbox ${id} is ${sb.state}, not running`,
        sb.state === 'stopped' || sb.state === 'paused'
          ? `start it first:  pt sandbox ${sb.state === 'paused' ? 'resume' : 'start'} ${id}`
          : 'wait for it to reach "running", then retry',
      );
    }

    const { default: WebSocket } = await import('ws');
    const wsUrl = ctx.apiUrl.replace(/^http/, 'ws') + `/v1/sandboxes/${id}/terminal`;
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${ctx.token}` } });

    const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
    const isTTY = !!stdin.isTTY;
    let done = false;

    return await new Promise<void>((resolve) => {
      // Idempotent teardown — MUST run on every exit path or the user's
      // terminal is left in raw mode (invisible input, broken echo).
      const cleanup = (code: number, msg?: string) => {
        if (done) return; done = true;
        clearTimeout(idle);
        try { if (isTTY && stdin.setRawMode) stdin.setRawMode(false); } catch {}
        stdin.pause();
        stdin.removeListener('data', onStdin);
        stdin.removeListener('end', onEnd);
        try { ws.close(); } catch {}
        try { ws.terminate(); } catch {}
        if (isTTY) process.stdout.write('\x1b[0m');     // reset any lingering SGR
        if (msg) process.stderr.write(msg);
        process.off('exit', onProcExit);
        // exit directly: raw-mode stdin keeps the loop alive otherwise
        process.exit(code);
      };
      const onProcExit = () => { try { if (isTTY && stdin.setRawMode) stdin.setRawMode(false); } catch {} };
      process.on('exit', onProcExit);

      const onStdin = (d: Buffer) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); };
      // Non-TTY (piped/scripted): when input ends, tell the shell to exit
      // (Ctrl-D). The host doesn't always propagate the shell's exit back as a
      // WS close, so arm an idle timer — once output goes quiet after the last
      // input, tear down deterministically. Interactive TTY sessions never end
      // stdin, so this path is scripting-only.
      let idle: ReturnType<typeof setTimeout> | undefined;
      const armIdle = () => { if (isTTY) return; clearTimeout(idle); idle = setTimeout(() => cleanup(0), 2500); };
      const onEnd = () => { try { if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from([0x04])); } catch {} armIdle(); };

      ws.on('open', () => {
        process.stderr.write(paint.dim(`✓ connected — ${id}   ${isTTY ? "(Ctrl-D or 'exit' to leave)" : ''}\n`));
        if (isTTY && stdin.setRawMode) stdin.setRawMode(true);
        stdin.resume();
        stdin.on('data', onStdin);
        stdin.on('end', onEnd);
      });
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        process.stdout.write(isBinary ? data : data.toString('utf8'));
        if (idle) armIdle();  // fresh output resets the quiet-timer
      });
      ws.on('close', () => cleanup(0, paint.dim(`✗ ${id} — connection closed\n`)));
      ws.on('error', (e: Error) => cleanup(1, paint.red(`connection error: ${e.message}\n`)));

      void resolve; // handler awaits; cleanup exits the process
    });
  }),
});

export const sandboxCommand = defineCommand({
  meta: { name: 'sandbox', description: 'Create and manage sandboxes.' },
  subCommands: {
    list, ls: list, get, create, exec, ssh, shell: ssh, wait: waitCmd, expose, open,
    cp, fs: fsCmd,
    snapshot, snapshots, fork, clone, resize, metrics, egress,
    stop: lifecycle('stop', 'stop', 'stopped'), start: lifecycle('start', 'start', 'started'),
    pause: lifecycle('pause', 'pause', 'paused'), resume: lifecycle('resume', 'resume', 'resumed'),
    rm, delete: rm,
  },
});
