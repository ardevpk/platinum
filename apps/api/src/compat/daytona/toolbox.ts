// Daytona toolbox — per-sandbox process and filesystem operations, served under
// `/toolbox/{id}/...`. Separate router from the control plane so `/toolbox/:id`
// paths never collide with the control-plane `GET /:id`. Reuses the neutral
// exec/file services (which run in the guest over vsock).

import { Hono } from 'hono';
import { authenticateCompat } from '../core/auth';
import { CompatError, resolveFullId } from '../core/sandboxService';
import { internalRequest } from '../core/dispatch';
import { exec, runCode } from '../core/execService';
import * as fs from '../core/fileService';
import type { AuthCtx, NeutralFileEntry } from '../core/types';

type Vars = { auth: AuthCtx };

function err(status: number, message: string, code: string) { return { statusCode: status, message, code }; }
function fail(c: any, e: unknown) {
  if (e instanceof CompatError) return c.json(err(e.status, e.message, e.code ?? 'error'), e.status as any);
  const status = (e as any)?.status ?? 500;
  return c.json(err(status, e instanceof Error ? e.message : String(e), 'internal'), status);
}

// daytona_toolbox_api_client `FileInfo` requires non-null group/owner/
// permissions(str)/mode(str)/modTime(str)/modifiedAt/isDir/size/name.
function toFileInfo(e: NeutralFileEntry) {
  const modTime = e.mtimeMs != null ? new Date(e.mtimeMs).toISOString() : '';
  const permissions = typeof e.mode === 'number'
    ? (e.mode & 0o777).toString(8).padStart(3, '0')
    : String(e.mode ?? '0');
  return {
    name: e.name, isDir: e.isDir, size: e.size,
    mode: permissions, permissions,
    modTime, modifiedAt: modTime,
    owner: 'root', group: 'root',
  };
}

export const daytonaToolboxRoute = new Hono<{ Variables: Vars }>();

daytonaToolboxRoute.use('*', async (c, next) => {
  const auth = await authenticateCompat(c.req.raw, 'daytona');
  if (!auth) return c.json(err(401, 'Invalid or missing API key', 'unauthorized'), 401);
  c.set('auth', auth);
  await next();
});

// ── process ──────────────────────────────────────────────────────────────
// The vendor's ExecuteResponse is { exitCode?, result } — it has NO stderr
// field, so `result` has to carry the combined output. Returning stdout alone
// meant a failing command came back as an exit code with an empty message.
// Exactly one newline joins the two streams; an empty side adds nothing.
function combinedOutput(stdout: string, stderr: string): string {
  if (!stdout) return stderr;
  if (!stderr) return stdout;
  return stdout.endsWith('\n') ? stdout + stderr : `${stdout}\n${stderr}`;
}

// `artifacts.stdout` is stdout ONLY — that field is specifically stdout in the
// vendor shape, so it must not become the combined stream.
// `artifacts.charts` is ALWAYS []: nothing in this stack extracts charts from a
// run, so there is no data to populate it from. It is not a stub awaiting a
// value — do not fabricate one.
function execResponse(r: { exitCode: number; stdout: string; stderr: string; error?: string }) {
  // A transport-level failure (interpreter missing, timeout, dead RPC) writes
  // nothing to stderr and puts its message in `error` — the only place left to
  // surface it is `result`, or the caller gets an exit code and no reason. The
  // guest only sets `error` when the command did NOT complete normally, so this
  // never appends noise to a program's own output.
  const stderr = r.stderr || r.error || '';
  return {
    exitCode: r.exitCode,
    result: combinedOutput(r.stdout, stderr),
    artifacts: { stdout: r.stdout, charts: [] },
  };
}

// `env` and `envs` are both seen in the wild for the same field. Take whichever
// actually carries values so an empty `env: {}` can't shadow a populated `envs`.
function pickEnv(...candidates: unknown[]): Record<string, string> | undefined {
  for (const c of candidates) {
    if (c && typeof c === 'object' && Object.keys(c).length) return c as Record<string, string>;
  }
  return undefined;
}

// POST /toolbox/:id/process/execute  { command, cwd?, env?/envs?, timeout? }
daytonaToolboxRoute.post('/:id/process/execute', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const r = await exec(c.get('auth'), c.req.param('id'), b.command ?? '', {
      cwd: b.cwd, env: pickEnv(b.env, b.envs), timeoutMs: typeof b.timeout === 'number' ? b.timeout * 1000 : undefined,
    });
    return c.json(execResponse(r));
  } catch (e) { return fail(c, e); }
});

// POST /toolbox/:id/process/code-run  { code, language?, argv?, envs?/env?, timeout? }
// argv and env are first-class vendor params; execService composes the
// interpreter invocation so both are actually honored.
daytonaToolboxRoute.post('/:id/process/code-run', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const r = await runCode(c.get('auth'), c.req.param('id'), b.code ?? '', {
      lang: b.language ?? b.lang, argv: b.argv, env: pickEnv(b.envs, b.env),
      timeoutMs: typeof b.timeout === 'number' ? b.timeout * 1000 : undefined,
    });
    return c.json(execResponse(r));
  } catch (e) { return fail(c, e); }
});

// ── filesystem ──────────────────────────────────────────────────────────
daytonaToolboxRoute.get('/:id/files', async (c) => {
  try {
    const entries = await fs.listDir(c.get('auth'), c.req.param('id'), c.req.query('path') ?? '/');
    return c.json(entries.map(toFileInfo));
  } catch (e) { return fail(c, e); }
});
daytonaToolboxRoute.get('/:id/files/download', async (c) => {
  try {
    const bytes = await fs.readFile(c.get('auth'), c.req.param('id'), c.req.query('path') ?? '');
    return c.body(bytes as any, 200, { 'content-type': 'application/octet-stream' });
  } catch (e) { return fail(c, e); }
});
daytonaToolboxRoute.post('/:id/files/upload', async (c) => {
  try {
    // Daytona uploads multipart; accept either a multipart file or a raw body.
    const path = c.req.query('path') ?? '';
    let data: Uint8Array | string;
    const ct = c.req.header('content-type') ?? '';
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const f = form.get('file');
      data = f instanceof File ? new Uint8Array(await f.arrayBuffer()) : String(f ?? '');
    } else {
      data = new Uint8Array(await c.req.arrayBuffer());
    }
    await fs.writeFile(c.get('auth'), c.req.param('id'), path, data);
    return c.body(null, 200);
  } catch (e) { return fail(c, e); }
});

// Current SDKs use indexed multipart fields for both single and batch uploads:
// files[0].path + files[0].file, files[1].path + files[1].file, ...
daytonaToolboxRoute.post('/:id/files/bulk-upload', async (c) => {
  try {
    const form = await c.req.formData();
    let count = 0;
    for (let i = 0; ; i++) {
      const path = form.get(`files[${i}].path`);
      const file = form.get(`files[${i}].file`);
      if (path == null && file == null) break;
      if (typeof path !== 'string' || !(file instanceof File)) {
        throw new CompatError(400, `invalid upload entry ${i}`, 'invalid_request');
      }
      await fs.writeFile(c.get('auth'), c.req.param('id'), path, new Uint8Array(await file.arrayBuffer()));
      count++;
    }
    if (!count) throw new CompatError(400, 'no files supplied', 'invalid_request');
    return c.body(null, 200);
  } catch (e) { return fail(c, e); }
});

const BULK_DOWNLOAD_MAX_PATHS = 64;
const BULK_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024; // 128 MiB total cap (DoS guard)
const BULK_DOWNLOAD_CONCURRENCY = 4;

// Read every requested path with bounded concurrency (≤4 in flight), tracking
// cumulative bytes and aborting the whole batch the moment the total exceeds the
// cap. The 413 is thrown BEFORE the response is committed so the caller sees a
// clean status (a mid-stream error could not change an already-sent 200). Peak
// memory is bounded by the cap; the old double-buffer (a full `parts` array PLUS
// a second combined body copy) is gone — the output is streamed part-by-part.
async function readBulkPaths(auth: AuthCtx, id: string, paths: string[]): Promise<Array<{ path: string; data: Uint8Array }>> {
  const parts: Array<{ path: string; data: Uint8Array }> = new Array(paths.length);
  let total = 0;
  let nextIndex = 0;
  let aborted = false;
  async function worker() {
    while (!aborted) {
      const i = nextIndex++;
      if (i >= paths.length) return;
      const data = await fs.readFile(auth, id, paths[i]);
      total += data.length;
      if (total > BULK_DOWNLOAD_MAX_BYTES) {
        aborted = true;
        throw new CompatError(413, 'download too large; max 128 MiB total', 'result_too_large');
      }
      parts[i] = { path: paths[i], data };
    }
  }
  const workers = Array.from({ length: Math.min(BULK_DOWNLOAD_CONCURRENCY, paths.length) }, () => worker());
  await Promise.all(workers);
  return parts;
}

daytonaToolboxRoute.post('/:id/files/bulk-download', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    if (!Array.isArray(body.paths) || !body.paths.length) throw new CompatError(400, 'paths required', 'invalid_request');
    if (body.paths.length > BULK_DOWNLOAD_MAX_PATHS) throw new CompatError(400, 'too many paths; max 64', 'invalid_request');
    // Validate ALL entries are strings up front — before any read is issued.
    for (const path of body.paths) {
      if (typeof path !== 'string') throw new CompatError(400, 'path must be a string', 'invalid_request');
    }
    const parts = await readBulkPaths(c.get('auth'), c.req.param('id'), body.paths as string[]);

    // Stream the multipart body part-by-part so no combined buffer is ever
    // materialized. The boundary + Content-Disposition/part-header byte format is
    // byte-for-byte what the previous helper emitted (the @daytona/sdk busboy
    // parser depends on it): `--<boundary>\r\n` + form-data headers + `\r\n\r\n`,
    // then the file bytes, then a trailing `\r\n`; closed by `--<boundary>--\r\n`.
    const boundary = `pt-${crypto.randomUUID()}`;
    const enc = new TextEncoder();
    let idx = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (idx < parts.length) {
          const part = parts[idx++];
          const filename = part.path.replace(/["\r\n]/g, '_');
          controller.enqueue(enc.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
            `Content-Type: application/octet-stream\r\nContent-Length: ${part.data.length}\r\n\r\n`,
          ));
          controller.enqueue(part.data);
          controller.enqueue(enc.encode('\r\n'));
        } else {
          controller.enqueue(enc.encode(`--${boundary}--\r\n`));
          controller.close();
        }
      },
    });
    return c.body(stream as any, 200, { 'content-type': `multipart/form-data; boundary=${boundary}` });
  } catch (e) { return fail(c, e); }
});
daytonaToolboxRoute.post('/:id/files/folder', async (c) => {
  try { await fs.mkdir(c.get('auth'), c.req.param('id'), c.req.query('path') ?? ''); return c.body(null, 200); }
  catch (e) { return fail(c, e); }
});
daytonaToolboxRoute.delete('/:id/files', async (c) => {
  try { await fs.deleteFile(c.get('auth'), c.req.param('id'), c.req.query('path') ?? '', { recurse: c.req.query('recursive') === 'true' }); return c.body(null, 200); }
  catch (e) { return fail(c, e); }
});
daytonaToolboxRoute.get('/:id/files/info', async (c) => {
  try {
    const s = await fs.stat(c.get('auth'), c.req.param('id'), c.req.query('path') ?? '');
    return c.json(toFileInfo(s));
  } catch (e) { return fail(c, e); }
});
daytonaToolboxRoute.get('/:id/files/find', async (c) => {
  try {
    const matches = await fs.find(c.get('auth'), c.req.param('id'), c.req.query('path') ?? '/', c.req.query('pattern') ?? '*');
    return c.json(matches);
  } catch (e) { return fail(c, e); }
});

// ── info / system ───────────────────────────────────────────────────────
// The small read-only endpoints ordinary SDK flows call before doing real work
// (getUserHomeDir / getWorkDir / getMetricsLatest / port probing). There is no
// in-guest toolbox daemon here, so each is shimmed from a single exec or from
// the native metrics endpoint. Every one of them used to fall through to the
// 501 catch-all, which broke otherwise-plain client code.

const INFO_EXEC_TIMEOUT_MS = 10_000;

// Run a one-line probe in the guest and return its trimmed stdout, or '' when
// the command was unavailable / failed. Callers pick their own fallback; a
// missing busybox applet must never surface as a 500.
async function probe(auth: AuthCtx, id: string, script: string): Promise<string> {
  const r = await exec(auth, id, script, { timeoutMs: INFO_EXEC_TIMEOUT_MS });
  return r.exitCode === 0 ? r.stdout.trim() : '';
}

// $HOME is not a real answer here. The kernel hands PID 1 a fixed
// `HOME=/ TERM=linux` environment, pt-init never replaces it, and the in-VM
// agent runs every exec with its own inherited env — so a plain `printf %s
// "$HOME"` reports `/` for every sandbox on the default rootfs (and for
// Docker-derived templates too, since images carry HOME in Config.Env only when
// a Dockerfile sets it explicitly). Treat a set-but-inherited `/` as unset and
// fall back to the passwd entry for the effective uid, then to /root — exec
// always runs as root in the guest, and the busybox rootfs has no /etc/passwd
// at all. Uses only id/grep/head/cut, all busybox applets. Nothing here is
// caller-controlled. Exported for the shell-semantics test.
export const HOME_DIR_CMD =
  'h="$HOME"; ' +
  'if [ -z "$h" ] || [ "$h" = "/" ]; then u="$(id -u 2>/dev/null || echo 0)"; ' +
  'h="$(grep -E "^[^:]*:[^:]*:${u}:" /etc/passwd 2>/dev/null | head -n 1 | cut -d: -f6)"; fi; ' +
  'printf %s "${h:-/root}"';

daytonaToolboxRoute.get('/:id/user-home-dir', async (c) => {
  try {
    const dir = await probe(c.get('auth'), c.req.param('id'), HOME_DIR_CMD);
    return c.json({ dir: dir || '/root' });
  } catch (e) { return fail(c, e); }
});

daytonaToolboxRoute.get('/:id/work-dir', async (c) => {
  try {
    const dir = await probe(c.get('auth'), c.req.param('id'), 'pwd');
    return c.json({ dir: dir || '/' });
  } catch (e) { return fail(c, e); }
});

// No in-guest daemon exists, so report this compatibility layer's own identity.
// Deliberately NOT a version number that could be read as a vendor daemon build.
const TOOLBOX_VERSION = 'platinum-compat-1';

daytonaToolboxRoute.get('/:id/version', async (c) => {
  try {
    // Scoped existence check so a probe against an unknown/foreign id 404s
    // rather than reporting a version for a sandbox the caller cannot see.
    await resolveFullId(c.get('auth'), c.req.param('id'));
    return c.json({ version: TOOLBOX_VERSION });
  } catch (e) { return fail(c, e); }
});

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const scaled = (v: unknown, mult: number): number | undefined => {
  const n = finite(v);
  return n == null ? undefined : Math.round(n * mult);
};

// GET /:id/system/metrics — the vendor's point-in-time usage sample, sourced
// from the native /v1/sandboxes/:id/metrics (allocated resources + the passive
// heartbeat sample). Memory/disk are reported in BYTES on this surface.
// cpu_pct/mem_used_mb/disk_used_mb are null until the first heartbeat lands
// (~30s after start); those keys are OMITTED rather than sent as null, so a
// generated client with non-nullable optional fields cannot trip over them.
//
// `diskFree` and `memCache` are likewise omitted rather than guessed: the two
// disk figures have different bases (total = the allocated image size, used =
// the guest's own statfs, which is smaller by fs metadata + the ext4 root
// reserve), so subtracting them would publish a free-space number that is
// systematically too large, and there is no page-cache figure to report at all.
daytonaToolboxRoute.get('/:id/system/metrics', async (c) => {
  try {
    const auth = c.get('auth');
    const full = await resolveFullId(auth, c.req.param('id'));
    const res = await internalRequest<any>(auth, 'GET', `/${full}/metrics`);
    if (res.status >= 400) {
      const msg = res.body?.error ?? res.body?.message ?? `metrics unavailable (${res.status})`;
      throw new CompatError(res.status, String(msg), res.body?.code ?? 'error');
    }
    const m = res.body ?? {};
    const ts = typeof m.ts === 'string' ? m.ts : new Date().toISOString();
    const tsMs = Date.parse(ts);

    const out: Record<string, number | string> = {
      timestamp: ts,
      timestampUnix: Math.floor((Number.isFinite(tsMs) ? tsMs : Date.now()) / 1000),
    };
    const cpuCount = finite(m.cpu_count);
    if (cpuCount != null) out.cpuCount = cpuCount;
    const cpuUsedPct = finite(m.cpu_pct);
    if (cpuUsedPct != null) out.cpuUsedPct = cpuUsedPct;
    const memTotal = scaled(m.mem_total_mb, MB);
    if (memTotal != null) out.memTotal = memTotal;
    const memUsed = scaled(m.mem_used_mb, MB);
    if (memUsed != null) out.memUsed = memUsed;
    const diskTotal = scaled(m.disk_total_gb, GB);
    if (diskTotal != null) out.diskTotal = diskTotal;
    const diskUsed = scaled(m.disk_used_mb, MB);
    if (diskUsed != null) out.diskUsed = diskUsed;
    return c.json(out);
  } catch (e) { return fail(c, e); }
});

// Listening-port discovery. The default rootfs is busybox-only and ships
// neither `ss` nor `netstat`, so /proc/net/tcp{,6} is the primary source and the
// two tools are only fallbacks. When nothing is readable the answer is an empty
// list — never a 500.
const PROC_NET_CMD = 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null';
const LISTEN_TABLE_CMDS = ['ss -ltn 2>/dev/null', 'netstat -ltn 2>/dev/null'];

// /proc/net/tcp{,6} columns: `sl local_address rem_address st ...`, where
// local_address is HEX_ADDR:HEX_PORT and st is 0A for LISTEN. The header row
// carries st='st', so it drops out without a special case.
function parseProcNetTcp(text: string): number[] {
  const ports: number[] = [];
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4 || f[3] !== '0A') continue;
    const port = parseInt(f[1].split(':')[1] ?? '', 16);
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.push(port);
  }
  return ports;
}

// `ss -ltn` and `netstat -ltn` rows both carry a LISTEN token plus an
// address:port local column; the peer column is `*:*` / `0.0.0.0:*`, which never
// matches a numeric suffix, so the first match on a row is the local port.
function parseListenTable(text: string): number[] {
  const ports: number[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('LISTEN')) continue;
    for (const tok of line.trim().split(/\s+/)) {
      const m = /:(\d{1,5})$/.exec(tok);
      if (!m) continue;
      const port = parseInt(m[1], 10);
      if (port > 0 && port <= 65535) ports.push(port);
      break;
    }
  }
  return ports;
}

// Empty stdout is the "tool absent" signal, not a zero-listener answer: every
// one of these commands prints a header row even with nothing listening. Exit
// codes are deliberately ignored — `cat` returns non-zero when only
// /proc/net/tcp6 is missing, having already printed the IPv4 table.
async function listeningPorts(auth: AuthCtx, id: string): Promise<number[]> {
  const proc = await exec(auth, id, PROC_NET_CMD, { timeoutMs: INFO_EXEC_TIMEOUT_MS });
  let ports: number[] | undefined;
  if (proc.stdout.trim() !== '') {
    ports = parseProcNetTcp(proc.stdout);
  } else {
    for (const cmd of LISTEN_TABLE_CMDS) {
      const r = await exec(auth, id, cmd, { timeoutMs: INFO_EXEC_TIMEOUT_MS });
      if (r.stdout.trim() !== '') { ports = parseListenTable(r.stdout); break; }
    }
  }
  return [...new Set(ports ?? [])].sort((a, b) => a - b);
}

daytonaToolboxRoute.get('/:id/port', async (c) => {
  try { return c.json({ ports: await listeningPorts(c.get('auth'), c.req.param('id')) }); }
  catch (e) { return fail(c, e); }
});

daytonaToolboxRoute.get('/:id/port/:port/in-use', async (c) => {
  try {
    // Validated as an integer here and compared in TS — the value is never
    // interpolated into a shell command.
    const raw = c.req.param('port');
    const port = /^\d{1,5}$/.test(raw) ? parseInt(raw, 10) : NaN;
    if (!(port >= 1 && port <= 65535)) {
      throw new CompatError(400, 'port must be an integer between 1 and 65535', 'invalid_request');
    }
    const ports = await listeningPorts(c.get('auth'), c.req.param('id'));
    return c.json({ isInUse: ports.includes(port) });
  } catch (e) { return fail(c, e); }
});

// Sessions (background/streaming) + computerUse are GAPs handled in later phases.
daytonaToolboxRoute.all('*', (c) =>
  c.json(err(501, `Daytona-compat toolbox: ${c.req.method} ${c.req.path} not implemented yet`, 'not_implemented'), 501),
);
