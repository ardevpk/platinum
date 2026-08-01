// Vendor-neutral fileService — the native call each op emits.
//
// Drives the REAL fileService with core/dispatch stubbed, so every assertion is
// on the exact native request the service produces: the endpoint it targets
// (find = FILENAME glob, grep = CONTENT search — the pair that is easy to wire
// to the wrong one), the replace body, and the fully composed `sh -c` line the
// exec shims build, which is where the shell quoting lives. sandboxService is
// real apart from resolveFullId, so CompatError keeps its class identity.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { describe, it, expect, beforeEach, mock } from 'bun:test';

type Call = { method: string; path: string; body?: any; query?: any };
const calls: Call[] = [];
// Response the stubbed dispatcher returns; per-test overridable.
let respond: (call: Call) => { status: number; body: any } = () => ({ status: 200, body: {} });

mock.module('./dispatch', () => ({
  internalRequest: async (_auth: any, method: string, path: string, body?: any, query?: any) => {
    const call = { method, path, body, query };
    calls.push(call);
    return respond(call);
  },
  internalRequestRaw: async () => ({ status: 200, bytes: new Uint8Array(), contentType: 'application/octet-stream' }),
}));

const actualSvc = await import('./sandboxService');
mock.module('./sandboxService', () => ({
  ...actualSvc,
  resolveFullId: async (_auth: any, id: string) => `sbx_${id}`,
}));

const { CompatError } = actualSvc;
const fs = await import('./fileService');

const auth: any = { role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' };

// The exec line the service handed to the guest (native /exec takes argv).
function execLine(): string {
  const call = calls.find((c) => c.path.endsWith('/exec'));
  return call?.body?.cmd?.[2] ?? '';
}
function execResult(r: { stdout?: string; stderr?: string; exit_code?: number }) {
  return () => ({ status: 200, body: { result: { stdout: '', stderr: '', exit_code: 0, ...r } } });
}

beforeEach(() => {
  calls.length = 0;
  respond = () => ({ status: 200, body: {} });
});

describe('fileService search ops', () => {
  it('find hits the FILENAME endpoint and returns matches', async () => {
    respond = () => ({ status: 200, body: { ok: true, matches: ['/w/a.txt'] } });
    const out = await fs.find(auth, 'x', '/w', '*.txt', { max: 10 });
    expect(out).toEqual(['/w/a.txt']);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/sbx_x/files/find');
    expect(calls[0].query).toEqual({ path: '/w', pattern: '*.txt', max: 10 });
  });

  it('grep hits the CONTENT endpoint and returns raw grep lines', async () => {
    respond = () => ({ status: 200, body: { ok: true, lines: ['/w/a.txt:1:hello'] } });
    const out = await fs.grep(auth, 'x', '/w', 'hel+o');
    expect(out).toEqual(['/w/a.txt:1:hello']);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/sbx_x/files/grep');
    expect(calls[0].query).toEqual({ path: '/w', pattern: 'hel+o', max: undefined });
  });

  it('maps a native error status onto CompatError', async () => {
    respond = () => ({ status: 404, body: { error: 'sandbox not found' } });
    await expect(fs.grep(auth, 'x', '/w', 'p')).rejects.toMatchObject({ status: 404, message: 'sandbox not found' });
  });

  it('refuses a partial result: ok:false is a timed-out search, not an empty one', async () => {
    // The guest's `ok` is "did not time out" — a grep that matched nothing still
    // reports ok:true — so ok:false with hits is a truncated answer that must
    // not be handed back as if it were complete.
    respond = () => ({ status: 200, body: { ok: false, lines: ['/w/a.txt:1:partial'] } });
    await expect(fs.grep(auth, 'x', '/', 'p')).rejects.toMatchObject({ status: 504, code: 'search_incomplete' });

    respond = () => ({ status: 200, body: { ok: false, matches: ['/w/a.txt'] } });
    await expect(fs.find(auth, 'x', '/', '*')).rejects.toMatchObject({ status: 504, code: 'search_incomplete' });
  });

  it('an empty but complete result is success, not an error', async () => {
    respond = () => ({ status: 200, body: { ok: true, lines: [] } });
    expect(await fs.grep(auth, 'x', '/w', 'nothing-matches')).toEqual([]);
  });
});

describe('fileService replaceInFiles', () => {
  it('posts path/find/replace with the default glob', async () => {
    respond = () => ({ status: 200, body: { ok: true, stdout: '', stderr: '' } });
    const r = await fs.replaceInFiles(auth, 'x', { path: '/w/a.txt', find: 'foo', replace: 'bar' });
    expect(r).toEqual({ ok: true, stdout: '', stderr: '' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/sbx_x/files/replace');
    expect(calls[0].body).toEqual({ path: '/w/a.txt', find: 'foo', replace: 'bar', glob: '*' });
  });

  it('passes the native stdout/stderr through untouched', async () => {
    // Native runs sed with `2>&1`, so guest-side diagnostics arrive on stdout
    // while ok stays true; the service must not swallow or reinterpret either
    // stream — the caller decides what counts as failure.
    respond = () => ({ status: 200, body: { ok: true, stdout: "sed: can't read /w/a.txt\n", stderr: '' } });
    const r = await fs.replaceInFiles(auth, 'x', { path: '/w/a.txt', find: 'foo', replace: '', glob: '*.txt' });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain("can't read");
    expect(r.stderr).toBe('');
    expect(calls[0].body.glob).toBe('*.txt');
  });
});

describe('fileService move (exec shim)', () => {
  it('single-quotes both operands and ends option parsing', async () => {
    respond = execResult({});
    await fs.move(auth, 'x', '/w/a b.txt', '/w/-weird name');
    expect(calls[0].path).toBe('/sbx_x/exec');
    expect(execLine()).toBe("mv -- '/w/a b.txt' '/w/-weird name'");
  });

  it('neutralises a quote-escape attempt in a path', async () => {
    respond = execResult({});
    await fs.move(auth, 'x', "/w/x'; rm -rf /; echo '", '/w/dst');
    // The injected `;` stays INSIDE the single-quoted operand: the shell sees
    // one argument, never a second command.
    expect(execLine()).toBe("mv -- '/w/x'\\''; rm -rf /; echo '\\''' '/w/dst'");
  });

  it('rejects an empty operand and a NUL byte without exec\'ing', async () => {
    await expect(fs.move(auth, 'x', '', '/w/dst')).rejects.toMatchObject({ status: 400 });
    await expect(fs.move(auth, 'x', '/w/a\0b', '/w/dst')).rejects.toMatchObject({ status: 400 });
    expect(calls.length).toBe(0);
  });

  it('turns a non-zero exit into a CompatError carrying stderr', async () => {
    respond = execResult({ exit_code: 1, stderr: "mv: cannot stat '/w/a': No such file or directory\n" });
    const err = await fs.move(auth, 'x', '/w/a', '/w/b').catch((e) => e);
    expect(err).toBeInstanceOf(CompatError);
    expect(err.status).toBe(400);
    expect(err.message).toBe("mv: cannot stat '/w/a': No such file or directory");
  });

  it('fails when the exec itself failed with no exit status', async () => {
    // The queued-exec fallback answers 200 with a null result and an error
    // string; exit_code is absent, so an exitCode-only check would read 0 and
    // report a 200 for a move that never ran.
    respond = () => ({ status: 200, body: { result: null, error: 'host agent not responding' } });
    await expect(fs.move(auth, 'x', '/w/a', '/w/b')).rejects.toMatchObject({ status: 400, message: 'host agent not responding' });
  });
});

describe('fileService setPermissions (exec shim)', () => {
  it('runs chmod only when a mode is given', async () => {
    respond = execResult({});
    await fs.setPermissions(auth, 'x', '/w/a b', { mode: '0644' });
    expect(execLine()).toBe("chmod 0644 -- '/w/a b'");
  });

  it('combines owner and group into one chown', async () => {
    respond = execResult({});
    await fs.setPermissions(auth, 'x', '/w/a', { owner: 'app', group: 'staff', mode: '755' });
    expect(execLine()).toBe("chmod 755 -- '/w/a' && chown -- 'app:staff' '/w/a'");
  });

  it('supports group-only and owner-only', async () => {
    respond = execResult({});
    await fs.setPermissions(auth, 'x', '/w/a', { group: 'staff' });
    expect(execLine()).toBe("chown -- ':staff' '/w/a'");

    calls.length = 0;
    await fs.setPermissions(auth, 'x', '/w/a', { owner: 'app' });
    expect(execLine()).toBe("chown -- 'app' '/w/a'");
  });

  it('keeps an option-shaped owner an operand, not a flag', async () => {
    respond = execResult({});
    // Quoting stops shell syntax but not option parsing: `--` must precede the
    // spec or chown would read this as its recursive flag.
    await fs.setPermissions(auth, 'x', '/w/a', { owner: '-R' });
    expect(execLine()).toBe("chown -- '-R' '/w/a'");
  });

  it('rejects a non-octal mode instead of letting chmod reinterpret it', async () => {
    await expect(fs.setPermissions(auth, 'x', '/w/a', { mode: 'u+x' })).rejects.toMatchObject({ status: 400 });
    await expect(fs.setPermissions(auth, 'x', '/w/a', { mode: '0999' })).rejects.toMatchObject({ status: 400 });
    expect(calls.length).toBe(0);
  });

  it('is a no-op when nothing is supplied', async () => {
    await fs.setPermissions(auth, 'x', '/w/a', {});
    expect(calls.length).toBe(0);
  });
});

describe('fileService ownership passthrough', () => {
  it('leaves owner/group undefined when the guest reports none', async () => {
    respond = () => ({ status: 200, body: { ok: true, size: 3, mode: 0o644, is_dir: false, mtime: 1 } });
    const e = await fs.stat(auth, 'x', '/w/a');
    expect(e.owner).toBeUndefined();
    expect(e.group).toBeUndefined();
  });

  it('carries uid/gid through as strings when present', async () => {
    respond = () => ({ status: 200, body: { ok: true, size: 3, mode: 0o644, is_dir: false, uid: 1000, gid: 20 } });
    const e = await fs.stat(auth, 'x', '/w/a');
    expect(e.owner).toBe('1000');
    expect(e.group).toBe('20');
  });

  it('prefers an explicit owner/group over uid/gid in a listing', async () => {
    respond = () => ({ status: 200, body: { ok: true, entries: [{ name: 'a', size: 1, mode: 0o644, is_dir: false, uid: 0, owner: 'app', gid: 0, group: 'staff' }] } });
    const [e] = await fs.listDir(auth, 'x', '/w');
    expect(e.owner).toBe('app');
    expect(e.group).toBe('staff');
  });
});
