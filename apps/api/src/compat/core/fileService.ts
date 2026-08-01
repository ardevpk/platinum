// Vendor-neutral filesystem ops. Maps onto the native /:id/files* endpoints
// (vsock RPC into the guest). Small reads/writes; bulk transfer is a later
// concern. read/write are byte-accurate; list/stat/mkdir/delete/find are JSON.

import { internalRequest, internalRequestRaw } from './dispatch';
import { exec, shellq } from './execService';
import { CompatError, resolveFullId } from './sandboxService';
import type { AuthCtx, NeutralFileEntry } from './types';

function check(status: number, bodyMsg?: string) {
  if (status >= 400) throw new CompatError(status, bodyMsg ?? `file op failed (${status})`, 'file_error');
}

// Ownership, if the payload carries it. The guest agent's stat/list ops report
// size/mode/is_dir/mtime ONLY — there is no uid/gid/owner/group anywhere in the
// vsock protocol today (invm-agent doStatFile/doListDir). Rather than invent a
// value, pass through whatever the payload has and leave the fields undefined
// otherwise, so callers get real data the day the guest starts reporting it.
function ownership(e: any): { owner?: string; group?: string } {
  return {
    owner: e?.owner ?? (e?.uid != null ? String(e.uid) : undefined),
    group: e?.group ?? (e?.gid != null ? String(e.gid) : undefined),
  };
}

// A guest path is the tenant's own business, but a NUL byte truncates it inside
// the guest's C string handling — the native file routes reject it at the edge
// and the exec-backed shims below must not be the way around that.
function assertGuestPath(path: string, field = 'path'): string {
  if (!path) throw new CompatError(400, `${field} required`, 'invalid_request');
  if (path.includes('\0')) throw new CompatError(400, `${field} contains NUL byte`, 'invalid_request');
  return path;
}

export async function readFile(auth: AuthCtx, id: string, path: string): Promise<Uint8Array> {
  const full = await resolveFullId(auth, id);
  const r = await internalRequestRaw(auth, 'GET', `/${full}/files`, { query: { path } });
  check(r.status);
  return r.bytes;
}

export async function writeFile(auth: AuthCtx, id: string, path: string, data: Uint8Array | string): Promise<void> {
  const full = await resolveFullId(auth, id);
  const r = await internalRequestRaw(auth, 'PUT', `/${full}/files`, { body: data, query: { path } });
  check(r.status);
}

export async function deleteFile(auth: AuthCtx, id: string, path: string, opts?: { recurse?: boolean }): Promise<void> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest(auth, 'DELETE', `/${full}/files`, undefined, { path, recurse: opts?.recurse ? 'true' : undefined });
  check(res.status, (res.body as any)?.error);
}

export async function listDir(auth: AuthCtx, id: string, path: string): Promise<NeutralFileEntry[]> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/list`, undefined, { path });
  check(res.status, (res.body as any)?.error);
  const entries: any[] = res.body?.entries ?? res.body ?? [];
  return entries.map((e) => ({
    name: e.name,
    isDir: !!e.is_dir,
    size: e.size ?? 0,
    mode: e.mode ?? 0,
    mtimeMs: e.mtime_ms ?? (typeof e.mtime === 'number' ? e.mtime : undefined),
    ...ownership(e),
  }));
}

export async function stat(auth: AuthCtx, id: string, path: string): Promise<NeutralFileEntry> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/stat`, undefined, { path });
  check(res.status, (res.body as any)?.error);
  const e = res.body ?? {};
  return {
    name: path.split('/').pop() ?? path,
    isDir: !!e.is_dir, size: e.size ?? 0, mode: e.mode ?? 0,
    mtimeMs: e.mtime_ms ?? (typeof e.mtime === 'number' ? e.mtime : undefined),
    ...ownership(e),
  };
}

export async function mkdir(auth: AuthCtx, id: string, path: string): Promise<void> {
  const full = await resolveFullId(auth, id);
  // Native /files/mkdir reads `path` from the query string, not the body.
  const res = await internalRequest(auth, 'POST', `/${full}/files/mkdir`, undefined, { path });
  check(res.status, (res.body as any)?.error);
}

// Both search ops answer 200 with a PARTIAL result when the guest-side command
// times out: the in-VM agent's `ok` is exactly "did not time out" (it is not an
// exit status, so a grep that matched nothing still reports ok). Returning those
// partial hits as if they were the whole answer is indistinguishable from "no
// more matches exist", so an incomplete search is an error, not a short list.
// (The native route also caps output at 500 lines; that truncation carries no
// flag, so it stays silent until the guest reports one.)
function assertComplete(body: any) {
  if (body?.ok === false) {
    throw new CompatError(504, body?.error ?? 'search did not complete in the sandbox', 'search_incomplete');
  }
}

// FILENAME search: `pattern` is a glob matched against each name under `path`
// (native shells out to `find -name`). Returns the matching paths.
export async function find(auth: AuthCtx, id: string, path: string, pattern: string, opts?: { max?: number }): Promise<string[]> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/find`, undefined, { path, pattern, max: opts?.max });
  check(res.status, (res.body as any)?.error);
  assertComplete(res.body);
  return res.body?.matches ?? [];
}

// CONTENT search — the other half of the pair above, and not interchangeable
// with it. `pattern` is an EXTENDED regex (native shells out to `grep -REHn`,
// i.e. ERE), never a glob. Returns raw grep lines, each `file:line:content`;
// parsing them is the caller's job because the framing is vendor-specific.
export async function grep(auth: AuthCtx, id: string, path: string, pattern: string, opts?: { max?: number }): Promise<string[]> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/grep`, undefined, { path, pattern, max: opts?.max });
  check(res.status, (res.body as any)?.error);
  assertComplete(res.body);
  return res.body?.lines ?? [];
}

// In-place find/replace under `path` (native runs `sed -i -E`, so `find` and
// `replace` are EREs, not literals). `glob` restricts which files are rewritten;
// the default '*' means every file under `path`, so pass a single file as `path`
// to confine the edit to it.
//
// NOTE for callers checking the outcome: the native route runs sed with `2>&1`,
// so sed's own diagnostics come back on STDOUT and `stderr` is effectively
// always empty. `ok` is the guest agent's did-not-time-out flag, not an exit
// status. A successful pass prints nothing at all, so non-empty stdout is the
// failure signal (see the toolbox `/files/replace` handler).
export async function replaceInFiles(
  auth: AuthCtx, id: string,
  opts: { path: string; find: string; replace: string; glob?: string },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'POST', `/${full}/files/replace`, {
    path: opts.path, find: opts.find, replace: opts.replace, glob: opts.glob ?? '*',
  });
  check(res.status, (res.body as any)?.error);
  return { ok: res.body?.ok !== false, stdout: res.body?.stdout ?? '', stderr: res.body?.stderr ?? '' };
}

// Move/rename. There is no native move op, so this is an exec shim: both
// operands are single-quoted (shellq) and `--` ends option parsing, so a path
// containing quotes/spaces or starting with '-' can never become shell syntax.
export async function move(auth: AuthCtx, id: string, source: string, destination: string): Promise<void> {
  assertGuestPath(source, 'source');
  assertGuestPath(destination, 'destination');
  const r = await exec(auth, id, `mv -- ${shellq(source)} ${shellq(destination)}`);
  // `error` matters as much as the exit code: the queued-exec fallback path
  // reports a host-side failure there with no exit status at all, which would
  // otherwise read as exitCode 0 and answer 200 for a move that never ran.
  if (r.exitCode !== 0 || r.error) {
    throw new CompatError(400, r.stderr.trim() || r.error || `move failed (exit ${r.exitCode})`, 'file_error');
  }
}

// chmod/chown. Also an exec shim (no native op). Every field is optional and
// only the supplied ones run. `mode` is validated as octal rather than merely
// quoted: chmod also accepts symbolic modes, so an unvalidated value would
// silently apply something other than the permissions the caller asked for.
export async function setPermissions(
  auth: AuthCtx, id: string, path: string,
  opts: { owner?: string; group?: string; mode?: string },
): Promise<void> {
  assertGuestPath(path);
  const cmds: string[] = [];
  if (opts.mode) {
    if (!/^[0-7]{3,4}$/.test(opts.mode)) {
      throw new CompatError(400, 'mode must be octal (e.g. 0644)', 'invalid_request');
    }
    cmds.push(`chmod ${opts.mode} -- ${shellq(path)}`);
  }
  // chown takes owner, :group, or owner:group — one call covers all three. `--`
  // goes BEFORE the spec, not just before the path: quoting stops shell syntax
  // but not option parsing, so an owner named `-R` would otherwise reach chown
  // as the recursive flag.
  const spec = opts.owner && opts.group ? `${opts.owner}:${opts.group}`
    : opts.owner ? opts.owner
    : opts.group ? `:${opts.group}`
    : null;
  if (spec) cmds.push(`chown -- ${shellq(spec)} ${shellq(path)}`);
  if (!cmds.length) return; // nothing requested — a no-op, not an error
  const r = await exec(auth, id, cmds.join(' && '));
  if (r.exitCode !== 0 || r.error) {
    throw new CompatError(400, r.stderr.trim() || r.error || `permissions failed (exit ${r.exitCode})`, 'file_error');
  }
}
