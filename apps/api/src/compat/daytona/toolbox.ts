// Daytona toolbox — per-sandbox process and filesystem operations, served under
// `/toolbox/{id}/...`. Separate router from the control plane so `/toolbox/:id`
// paths never collide with the control-plane `GET /:id`. Reuses the neutral
// exec/file services (which run in the guest over vsock).

import { Hono } from 'hono';
import { authenticateCompat } from '../core/auth';
import { CompatError } from '../core/sandboxService';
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

// Sessions (background/streaming) + computerUse are GAPs handled in later phases.
daytonaToolboxRoute.all('*', (c) =>
  c.json(err(501, `Daytona-compat toolbox: ${c.req.method} ${c.req.path} not implemented yet`, 'not_implemented'), 501),
);
