// Daytona toolbox — per-sandbox process and filesystem operations, served under
// `/toolbox/{id}/...`. Separate router from the control plane so `/toolbox/:id`
// paths never collide with the control-plane `GET /:id`. Reuses the neutral
// exec/file services (which run in the guest over vsock).

import { Hono, type Context } from 'hono';
import { authenticateCompat } from '../core/auth';
import { CompatError } from '../core/sandboxService';
import { exec, runCode } from '../core/execService';
import * as fs from '../core/fileService';
import type { AuthCtx, NeutralFileEntry } from '../core/types';

type Vars = { auth: AuthCtx };

function err(status: number, message: string, code: string) { return { statusCode: status, message, code }; }

// The client sorts errors into typed exception classes by code, so a code it
// does not recognise falls through to the generic base error and a caller's
// `catch (e instanceof <specific>Error)` never matches. Translate the codes with
// a clean equivalent; anything else (sandbox_not_running, payload_too_large,
// unsupported_feature, …) passes through UNCHANGED rather than being flattened
// into a constant — a code we do not have a mapping for is still information.
const VENDOR_CODES: Record<string, string> = {
  path_not_found: 'FILE_NOT_FOUND',
  permission_denied: 'FILE_ACCESS_DENIED',
  invalid_file_path: 'INVALID_FILE_PATH',
  file_read_failed: 'FILE_READ_FAILED',
};
function vendorCode(code: string | undefined, message: string): string {
  if (!code) return 'error';
  const mapped = VENDOR_CODES[code];
  if (mapped) return mapped;
  // Two cases the native layer leaves untagged, where the message is the only
  // signal: a rejected path shares the generic `bad_request` code with unrelated
  // 400s, and a guest EACCES arrives with no code at all.
  if (code === 'bad_request' && /^path contains/i.test(message)) return 'INVALID_FILE_PATH';
  if (/permission denied/i.test(message)) return 'FILE_ACCESS_DENIED';
  return code;
}

function fail(c: any, e: unknown) {
  if (e instanceof CompatError) return c.json(err(e.status, e.message, vendorCode(e.code, e.message)), e.status as any);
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
    // The guest reports no uid/gid/owner/group at all (see fileService
    // ownership()), so there is nothing to source these from today. The field
    // is required by the client type, so it is emitted as '' — "unknown" — in
    // preference to the 'root' this used to assert about every file in a
    // sandbox, which was wrong for anything a non-root process created.
    owner: e.owner ?? '', group: e.group ?? '',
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
// POST /toolbox/:id/process/execute  { command, cwd?, env?/envs?, timeout? }
//   → { exitCode, result }   (result = stdout; charts are a GAP → [])
daytonaToolboxRoute.post('/:id/process/execute', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const r = await exec(c.get('auth'), c.req.param('id'), b.command ?? '', {
      cwd: b.cwd, env: b.env ?? b.envs, timeoutMs: typeof b.timeout === 'number' ? b.timeout * 1000 : undefined,
    });
    return c.json({ exitCode: r.exitCode, result: r.stdout, artifacts: { stdout: r.stdout, charts: [] } });
  } catch (e) { return fail(c, e); }
});

// POST /toolbox/:id/process/code-run  { code, language?, argv?, envs?, timeout? }
daytonaToolboxRoute.post('/:id/process/code-run', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    if (b.argv?.length || Object.keys(b.envs ?? {}).length > 0) {
      throw new CompatError(501, 'Code arguments and environment overrides are not supported', 'unsupported_feature');
    }
    const r = await runCode(c.get('auth'), c.req.param('id'), b.code ?? '', {
      lang: b.language, timeoutMs: typeof b.timeout === 'number' ? b.timeout * 1000 : undefined,
    });
    return c.json({ exitCode: r.exitCode, result: r.stdout, artifacts: { stdout: r.stdout, charts: [] } });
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
// Single-file upload. Two paths, one handler: the generated api-client's
// uploadFile() moved to `upload-v2` in 0.201.0 and every published version from
// 0.113.0 to 0.200.1 posts to `upload`, so both stay wired rather than one
// replacing the other. (The high-level SDK's uploadFile/uploadFileStream go
// through bulk-upload, which was already served.) Both take the same request:
// either a multipart body with a `file` field, or a raw body.
async function handleUpload(c: Context<{ Variables: Vars }, '/:id/files/upload'>) {
  try {
    const path = c.req.query('path') ?? '';
    let data: Uint8Array | string;
    const ct = c.req.header('content-type') ?? '';
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const f = form.get('file');
      // The generated client marks `file` optional, so a zero-part multipart
      // body is a legal call. Refusing it is deliberate: the alternative is to
      // write a zero-byte file, which TRUNCATES whatever is already at `path`.
      // Destroying data on a request that carried none is not a service to the
      // caller; a 400 tells them what happened.
      if (f == null) throw new CompatError(400, 'no file supplied', 'invalid_request');
      data = f instanceof File ? new Uint8Array(await f.arrayBuffer()) : String(f);
    } else {
      data = new Uint8Array(await c.req.arrayBuffer());
    }
    await fs.writeFile(c.get('auth'), c.req.param('id'), path, data);
    // upload-v2 declares an UploadedFile { name, path, type } response (all
    // required) and sends `Accept: application/json`; an empty body would fail
    // a generated client that deserializes it. v1 declared a loose object and
    // ignores the body, so returning the same payload on both is safe.
    return c.json({ name: path.split('/').filter(Boolean).pop() ?? path, path, type: 'file' });
  } catch (e) { return fail(c, e); }
}
daytonaToolboxRoute.post('/:id/files/upload', handleUpload);
daytonaToolboxRoute.post('/:id/files/upload-v2', handleUpload);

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
// ── find vs search ──────────────────────────────────────────────────────
// Two operations that read alike and are not interchangeable:
//   GET /files/find?path=&pattern=    findInFiles → CONTENT grep → Match[]
//   GET /files/search?path=&pattern=  searchFiles → FILENAME glob → { files }
// `find` is the grep one. It used to be wired to the native FILENAME search and
// returned a bare string[], so every findInFiles() call got a 200 carrying the
// wrong operation's results in the wrong shape.

// Native grep is `grep -REHn`: one line per match, framed `file:line:content`.
// The split is positional — everything before a ':' is the file, the all-digits
// run between that ':' and the next is the line number, and the ENTIRE remainder
// (colons and all) is the content, which is why a content string full of colons
// survives intact. Scanning starts after the searched root, whose colons are
// known not to be separators, and steps to the next ':' whenever the segment it
// lands on is not numeric — that is how a path with a colon in it still parses.
// A line with no numeric segment at all is DROPPED: a skipped match is
// recoverable, a fabricated one is not.
//
// The framing is genuinely ambiguous and no parser fixes that here: a file named
// `2026-08-01T10:30:00.log` yields `…T10` + line 30, because that reading is
// indistinguishable from a real one. Only structured output from the guest
// (which the native route does not emit) can resolve it.
export function parseGrepMatch(raw: string, searchPath?: string): { file: string; line: number; content: string } | null {
  // Skip the searched root: grep echoes the path it was given, so any colon
  // inside that prefix is part of the filename, never a field separator.
  const from = searchPath && searchPath.length > 1 && raw.startsWith(searchPath) ? searchPath.length : 0;
  let colon = raw.indexOf(':', from);
  while (colon > 0) {
    const next = raw.indexOf(':', colon + 1);
    if (next < 0) return null;
    const seg = raw.slice(colon + 1, next);
    if (/^\d+$/.test(seg)) {
      const line = Number(seg);
      if (!Number.isSafeInteger(line)) return null;
      return { file: raw.slice(0, colon), line, content: raw.slice(next + 1) };
    }
    colon = next;
  }
  return null;
}

daytonaToolboxRoute.get('/:id/files/find', async (c) => {
  try {
    // ERE, not a glob — the native route runs `grep -E`.
    const pattern = c.req.query('pattern');
    if (!pattern) throw new CompatError(400, 'pattern required', 'invalid_request');
    const path = c.req.query('path') ?? '/';
    const lines = await fs.grep(c.get('auth'), c.req.param('id'), path, pattern);
    const matches: Array<{ file: string; line: number; content: string }> = [];
    for (const line of lines) {
      const m = parseGrepMatch(line, path);
      if (m) matches.push(m);
    }
    return c.json(matches);
  } catch (e) { return fail(c, e); }
});

daytonaToolboxRoute.get('/:id/files/search', async (c) => {
  try {
    const files = await fs.find(c.get('auth'), c.req.param('id'), c.req.query('path') ?? '/', c.req.query('pattern') ?? '*');
    return c.json({ files });
  } catch (e) { return fail(c, e); }
});

const REPLACE_MAX_FILES = 64;   // same list cap as bulk-download's paths
const REPLACE_CONCURRENCY = 4;  // same in-flight bound as bulk-download
// Whole-batch ceiling. Each native call can burn a 60 s guest timeout, so 64
// files at concurrency 4 could otherwise hold one HTTP request (and four vsock
// execs) for a quarter of an hour. Files not started by the deadline come back
// as failures rather than silently claiming success.
const REPLACE_DEADLINE_MS = 120_000;

// Bounded-concurrency map that preserves input order. readBulkPaths above is the
// same shape plus a cumulative-byte abort, which does not apply here.
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    for (;;) {
      const i = nextIndex++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

// POST /files/replace  { files: string[], pattern, newValue } → ReplaceResult[]
// Native /files/replace edits ONE path per call (it walks that path with
// `find`), so the list fans out into one call per file with `path` = the file,
// which also confines each edit to it.
daytonaToolboxRoute.post('/:id/files/replace', async (c) => {
  try {
    // `?? {}` covers a literal `null` body, which parses fine and would then
    // throw a TypeError on the field reads below — a 500 for a bad request.
    const b = (await c.req.json().catch(() => null)) ?? {};
    if (!Array.isArray(b.files) || !b.files.length) throw new CompatError(400, 'files required', 'invalid_request');
    if (b.files.length > REPLACE_MAX_FILES) throw new CompatError(400, `too many files; max ${REPLACE_MAX_FILES}`, 'invalid_request');
    for (const f of b.files) {
      if (typeof f !== 'string') throw new CompatError(400, 'file must be a string', 'invalid_request');
    }
    // Native rejects an empty find pattern; catch it here so the caller gets a
    // 400 with a message rather than a schema error from two layers down.
    if (typeof b.pattern !== 'string' || !b.pattern) throw new CompatError(400, 'pattern required', 'invalid_request');
    const newValue = typeof b.newValue === 'string' ? b.newValue : '';
    const auth = c.get('auth');
    const id = c.req.param('id');
    const failures: unknown[] = [];
    const deadline = Date.now() + REPLACE_DEADLINE_MS;
    // Run each DISTINCT path once: two identical entries would otherwise be two
    // concurrent `sed -i` passes over one file, and sed's write-temp-then-rename
    // makes the last writer win, dropping the other pass entirely.
    const unique = [...new Set(b.files as string[])];
    const results = await mapBounded(unique, REPLACE_CONCURRENCY, async (file) => {
      if (Date.now() > deadline) return { file, success: false, error: 'replace batch deadline exceeded' };
      try {
        const r = await fs.replaceInFiles(auth, id, { path: file, find: b.pattern, replace: newValue });
        // The native route runs sed with `2>&1`, so its diagnostics arrive on
        // STDOUT and stderr is effectively always empty; `ok` is a
        // did-not-time-out flag, not an exit status. A successful pass prints
        // nothing, so ANY output is the failure signal — checking stderr alone
        // would report success for every failed edit.
        const diag = r.stderr.trim() || r.stdout.trim();
        if (!r.ok || diag) return { file, success: false, error: diag || 'replace timed out' };
        return { file, success: true };
      } catch (e) {
        failures.push(e);
        return { file, success: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
    // Every distinct file failing is not a per-file result, it is a failed
    // request (gone sandbox, revoked scope). Surface the real status instead of
    // a 200 carrying N copies of the same error.
    if (failures.length === unique.length) throw failures[0];
    // One result per INPUT entry, in the caller's order (duplicates included).
    const byFile = new Map(results.map((r) => [r.file, r]));
    return c.json((b.files as string[]).map((f) => byFile.get(f)!));
  } catch (e) { return fail(c, e); }
});

// POST /files/move?source=&destination=  — exec shim (no native move op).
daytonaToolboxRoute.post('/:id/files/move', async (c) => {
  try {
    const source = c.req.query('source') ?? '';
    const destination = c.req.query('destination') ?? '';
    if (!source || !destination) throw new CompatError(400, 'source and destination required', 'invalid_request');
    await fs.move(c.get('auth'), c.req.param('id'), source, destination);
    return c.body(null, 200);
  } catch (e) { return fail(c, e); }
});

// POST /files/permissions?path=&owner=&group=&mode=  — exec shim (chmod/chown).
// owner/group/mode are each optional; only the supplied ones run.
daytonaToolboxRoute.post('/:id/files/permissions', async (c) => {
  try {
    const path = c.req.query('path');
    if (!path) throw new CompatError(400, 'path required', 'invalid_request');
    await fs.setPermissions(c.get('auth'), c.req.param('id'), path, {
      owner: c.req.query('owner'), group: c.req.query('group'), mode: c.req.query('mode'),
    });
    return c.body(null, 200);
  } catch (e) { return fail(c, e); }
});

// Sessions (background/streaming) + computerUse are GAPs handled in later phases.
daytonaToolboxRoute.all('*', (c) =>
  c.json(err(501, `Daytona-compat toolbox: ${c.req.method} ${c.req.path} not implemented yet`, 'not_implemented'), 501),
);
