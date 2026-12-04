// The in-guest half of a browser's files (files.ts): a small Node script the control plane runs
// as root inside the browser's sandbox (execInvm), over the directory of the browser's downloads
// or of its uploads. It depends on the image's `node` only.
//
//   list <dir> <owner> <sums-dir> <max>              prints {"ok":true,"files":[{name,size,created_at,sha256}],"count":n,"total_bytes":n}:
//                                                      the newest <max> files, hashed; count and bytes of all of them
//   stage <dir> <owner> <name> <stage-dir> <stage-id> prints {"ok":true,"path":...,"size":n}: a hard link
//                                                      to the file in a directory only root reads, which
//                                                      the control plane then streams and removes
//   remove <dir> <name>                               prints {"ok":true}
//
// A failure prints {"ok":false,"code":...,"error":...} and exits 1. `code` is not_found for a
// file that is not one of the directory's (or not there), bad_request for a name no file of it
// can have.
//
// Root acts here on a directory another user writes to (the downloads are Chromium's user's), so
// nothing that user puts there may lead root anywhere else:
//   - the directory is entered first, and only if the path is that directory itself (cwd's real
//     path, not a link to another place); every later step names files relative to it, so the
//     path swapped afterwards changes nothing;
//   - a file is opened without following a link and without blocking on a FIFO, and counts only
//     as a regular file of `owner`: never a symlink, a FIFO or a device, and never a hard link to
//     a file of another user (the launch settings' proxy credentials are nobody's, the request
//     signer's token root's). A file of `owner` itself is one that user could read and copy into
//     the directory anyway, so a second name of it gives nothing away (and a stream's staged
//     link is one too);
//   - its hash is read from that open file, and the staged link is checked to be the very inode
//     that was opened (device and inode), in a directory only root writes to, before it is served.
// Names are the API's (files.ts fileName): no slash, no leading dot, no control character, at
// most 255 bytes; Chromium's partial downloads (*.crdownload) are not files yet.

export const FILES_GUEST_SCRIPT = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [mode, dir, ...rest] = process.argv.slice(1);
const out = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(o.ok ? 0 : 1); };
const fail = (code, error) => out({ ok: false, code, error });
const NAME = /^[^/.\x00-\x1f\x7f][^/\x00-\x1f\x7f]*$/;
const okName = (n) => typeof n === 'string' && NAME.test(n) && Buffer.byteLength(n) <= 255 && !n.endsWith('.crdownload');
function uidOf(user) {
  if (user === 'root') return 0;
  for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) { const f = l.split(':'); if (f[0] === user && /^\d+$/.test(f[2])) return Number(f[2]); }
  return fail('no_owner', 'no user ' + user + ' in this guest');
}
/** Into the directory, if it is one and is that path itself. False when it does not exist. */
function enter() {
  try { process.chdir(dir); } catch (e) { if (e.code === 'ENOENT') return false; return fail('not_a_directory', 'cannot enter the directory: ' + e.code); }
  if (process.cwd() !== dir) fail('not_a_directory', 'the directory is a link to another place');
  return true;
}
/** One file of the directory, opened without following a link: a regular file of uid. */
function openFile(name, uid) {
  let fd;
  try { fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch { return null; }
  const st = fs.fstatSync(fd, { bigint: true });
  if (!st.isFile() || Number(st.uid) !== uid) { fs.closeSync(fd); return null; }
  return { fd, st };
}
function sha256(fd) {
  const h = crypto.createHash('sha256'), b = Buffer.allocUnsafe(1 << 20);
  for (let pos = 0, n; (n = fs.readSync(fd, b, 0, b.length, pos)) > 0; pos += n) h.update(b.subarray(0, n));
  return h.digest('hex');
}
const madeAt = (st) => new Date(Number(st.birthtimeMs) > 0 ? Number(st.birthtimeMs) : Number(st.mtimeMs)).toISOString();
/** A directory only this script's user (root) writes to, made if missing; refused if anything else is there.
 *  Only the directory itself is 0700: a parent it makes is 0755, since Chromium's user must reach the
 *  uploads directory beside it. */
function rootDir(d) {
  const missing = [];
  for (let p = d; !fs.existsSync(p); p = path.dirname(p)) missing.unshift(p);
  missing.forEach((p, i) => { try { fs.mkdirSync(p, { mode: i === missing.length - 1 ? 0o700 : 0o755 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } });
  const st = fs.lstatSync(d);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) fail('not_a_directory', d + ' is not this user\'s own directory');
}

if (mode === 'list') {
  const [owner, sums, maxRaw] = rest;
  const uid = uidOf(owner), max = Number(maxRaw) || 1000;
  rootDir(sums);
  if (!enter()) out({ ok: true, files: [], count: 0, total_bytes: 0 });
  // Every file's size and time first; only the newest max are hashed and returned.
  const all = [];
  for (const name of fs.readdirSync('.')) {
    if (!okName(name)) continue;
    const f = openFile(name, uid);
    if (!f) continue;
    fs.closeSync(f.fd);
    all.push({ name, st: f.st, at: madeAt(f.st) });
  }
  all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.name < b.name ? -1 : 1));
  const files = [], seen = new Set();
  for (const e of all.slice(0, max)) {
    const f = openFile(e.name, uid);
    if (!f) continue;
    try {
      // The hash of an unchanged file is kept by device, inode, size and change time.
      const key = [f.st.dev, f.st.ino, f.st.size, f.st.mtimeNs, f.st.ctimeNs].join('-');
      seen.add(key);
      let sum = '';
      try { sum = fs.readFileSync(path.join(sums, key), 'utf8'); } catch {}
      if (!/^[0-9a-f]{64}$/.test(sum)) {
        sum = sha256(f.fd);
        try { fs.writeFileSync(path.join(sums, key), sum, { mode: 0o600 }); } catch {}
      }
      files.push({ name: e.name, size: Number(f.st.size), created_at: madeAt(f.st), sha256: sum });
    } finally { fs.closeSync(f.fd); }
  }
  for (const k of fs.readdirSync(sums)) if (!seen.has(k)) try { fs.unlinkSync(path.join(sums, k)); } catch {}
  out({ ok: true, files, count: all.length, total_bytes: all.reduce((n, e) => n + Number(e.st.size), 0) });
} else if (mode === 'stage') {
  const [owner, name, stageDir, id] = rest;
  if (!okName(name) || !/^[A-Za-z0-9]{1,64}$/.test(id || '')) fail('bad_request', 'not a file name');
  const uid = uidOf(owner);
  rootDir(stageDir);
  // Links a stream never removed (a control plane that stopped mid-download) go after an hour.
  for (const e of fs.readdirSync(stageDir)) try { if (Date.now() - fs.lstatSync(path.join(stageDir, e)).ctimeMs > 3600e3) fs.unlinkSync(path.join(stageDir, e)); } catch {}
  if (!enter()) fail('not_found', 'no such file');
  const f = openFile(name, uid);
  if (!f) fail('not_found', 'no such file');
  const dest = path.join(stageDir, id);
  let copied = false;
  try {
    try { fs.linkSync(name, dest); }
    catch (e) {
      if (e.code !== 'EXDEV') throw e;
      // Another file system: a copy of the open file instead.
      const w = fs.openSync(dest, 'wx', 0o600), b = Buffer.allocUnsafe(1 << 20);
      try { for (let pos = 0, n; (n = fs.readSync(f.fd, b, 0, b.length, pos)) > 0; pos += n) fs.writeSync(w, b, 0, n); } finally { fs.closeSync(w); }
      copied = true;
    }
    // The link names the inode that was opened and checked, or the copy is root's own.
    const l = fs.lstatSync(dest, { bigint: true });
    const same = l.isFile() && (copied ? Number(l.uid) === process.getuid() && l.nlink === 1n : l.ino === f.st.ino && l.dev === f.st.dev);
    if (!same) { fs.unlinkSync(dest); fail('not_found', 'the file changed while it was opened'); }
    out({ ok: true, path: dest, size: Number(l.size), created_at: madeAt(f.st) });
  } finally { fs.closeSync(f.fd); }
} else if (mode === 'remove') {
  const [name] = rest;
  if (!okName(name)) fail('bad_request', 'not a file name');
  if (!enter()) fail('not_found', 'no such file');
  let st;
  try { st = fs.lstatSync(name); } catch { fail('not_found', 'no such file'); }
  if (st.isDirectory()) fail('not_found', 'no such file');
  fs.unlinkSync(name);
  out({ ok: true });
} else fail('bad_request', 'unknown mode');
`;

/** argv for execInvm: the directory's newest `max` files, hashed, newest first, with the count and bytes of all. */
export const listFilesCmd = (dir: string, owner: string, sumsDir: string, max: number): string[] =>
  ['node', '-e', FILES_GUEST_SCRIPT, 'list', dir, owner, sumsDir, String(max)];

/** argv for execInvm: a link to one file in `stageDir`, named `id`, for the control plane to stream. */
export const stageFileCmd = (dir: string, owner: string, name: string, stageDir: string, id: string): string[] =>
  ['node', '-e', FILES_GUEST_SCRIPT, 'stage', dir, owner, name, stageDir, id];

/** argv for execInvm: remove one file of the directory. */
export const removeFileCmd = (dir: string, name: string): string[] =>
  ['node', '-e', FILES_GUEST_SCRIPT, 'remove', dir, name];
