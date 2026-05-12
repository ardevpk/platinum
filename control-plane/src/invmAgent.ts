// Direct TCP client to the in-VM agent (TCP :18047 inside the sandbox).
// Bypasses the host_commands queue for synchronous ops — sub-50ms exec.
//
// Wire protocol (matches invm-agent/main.go):
//   request:  4-byte big-endian length || JSON body
//   response: 4-byte big-endian length || JSON body
// For read_file/write_file the body bytes follow the JSON header inline.

import { connect, type Socket } from "node:net";

const GUEST_PORT = 18047;

type ExecResult = { ok: boolean; stdout?: string; stderr?: string; exit_code?: number; error?: string };

export async function execInvm(ip: string, cmd: string[], timeoutMs = 30000): Promise<ExecResult> {
  return await rpcJSON<ExecResult>(ip, { op: "exec", cmd, timeout_ms: timeoutMs }, timeoutMs + 2000);
}

export async function pingInvm(ip: string, timeoutMs = 1000): Promise<boolean> {
  try { return !!(await rpcJSON<{ ok: boolean }>(ip, { op: "ping" }, timeoutMs)).ok; } catch { return false; }
}

export async function statFile(ip: string, path: string) {
  return await rpcJSON<{ ok: boolean; size?: number; mode?: number; is_dir?: boolean; mtime?: number; error?: string }>(
    ip, { op: "stat_file", path }, 5000);
}
export async function listDir(ip: string, path: string) {
  return await rpcJSON<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
    ip, { op: "list_dir", path }, 5000);
}
export async function deletePath(ip: string, path: string, recurse = false) {
  return await rpcJSON<{ ok: boolean; error?: string }>(ip, { op: "delete_path", path, recurse }, 10000);
}
export async function mkdir(ip: string, path: string, mode = 0o755) {
  return await rpcJSON<{ ok: boolean; error?: string }>(ip, { op: "mkdir", path, mode }, 5000);
}

// readFile reads the file from the guest and returns its bytes as a single Uint8Array.
// Caps at MAX_BUFFERED_FILE_BYTES — for larger files, callers should add a streaming
// path (see GAPS.md).
const MAX_BUFFERED_FILE_BYTES = 256 * 1024 * 1024;
export async function readFile(ip: string, path: string, timeoutMs = 120000): Promise<{ size: number; mode: number; data: Uint8Array }> {
  const sess = await openSession(ip, timeoutMs);
  try {
    await sess.send(jsonHeader({ op: "read_file", path }));
    const ack = await sess.readJSON<{ ok: boolean; size: number; mode: number; error?: string }>();
    if (!ack.ok) throw new Error(ack.error || "read_file failed");
    if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
    const data = ack.size > 0 ? await sess.readBytes(ack.size) : new Uint8Array(0);
    return { size: ack.size, mode: ack.mode, data };
  } finally {
    sess.close();
  }
}

// writeFile sends a JSON header + raw bytes. Body is buffered (caller passes Uint8Array).
export async function writeFile(ip: string, path: string, body: Uint8Array, mode = 0o644, timeoutMs = 120000): Promise<void> {
  const sess = await openSession(ip, timeoutMs);
  await sess.send(jsonHeader({ op: "write_file", path, size: body.length, mode }));
  await sess.send(body);
  const ack = await sess.readJSON<{ ok: boolean; error?: string }>();
  sess.close();
  if (!ack.ok) throw new Error(ack.error || "write_file failed");
}

// ───────────────────────── low-level session ─────────────────────────

type Session = {
  send(buf: Uint8Array): Promise<void>;
  readBytes(n: number): Promise<Uint8Array>;
  readJSON<T>(): Promise<T>;
  close(): void;
};

function jsonHeader(obj: any): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
}

async function openSession(ip: string, timeoutMs: number): Promise<Session> {
  // Bound the connect phase by timeoutMs — without this, a dead IP waits for the
  // kernel's tcp_syn_retries (~63 s default), which serialised the reconciler under
  // load and stalled phantom-running detection.
  const sock: Socket = await new Promise((resolve, reject) => {
    const s = connect({ host: ip, port: GUEST_PORT });
    const cancel = setTimeout(() => { s.destroy(new Error(`connect timeout ${timeoutMs}ms to ${ip}:${GUEST_PORT}`)); }, timeoutMs);
    const onErr = (e: Error) => { clearTimeout(cancel); s.removeAllListeners(); reject(e); };
    s.once("error", onErr);
    s.once("connect", () => { clearTimeout(cancel); s.removeListener("error", onErr); resolve(s); });
  });

  // Pull-style buffer: collect incoming data, hand out bytes on demand.
  const chunks: Buffer[] = [];
  let total = 0;
  let waiter: { n: number; resolve: (b: Uint8Array) => void; reject: (e: Error) => void } | null = null;
  let endErr: Error | null = null;

  const tryFulfill = () => {
    if (!waiter) return;
    if (total >= waiter.n) {
      const out = Buffer.alloc(waiter.n);
      let copied = 0;
      while (copied < waiter.n) {
        const c = chunks[0];
        const need = waiter.n - copied;
        if (c.length <= need) {
          c.copy(out, copied);
          copied += c.length;
          chunks.shift();
        } else {
          c.copy(out, copied, 0, need);
          chunks[0] = c.subarray(need);
          copied += need;
        }
      }
      total -= waiter.n;
      const w = waiter; waiter = null;
      w.resolve(new Uint8Array(out));
    } else if (endErr) {
      const w = waiter; waiter = null;
      w.reject(endErr);
    }
  };

  sock.on("data", (data) => { chunks.push(data); total += data.length; tryFulfill(); });
  sock.on("error", (e) => { endErr = e; tryFulfill(); });
  sock.on("end",   () => { endErr = endErr || new Error("connection closed"); tryFulfill(); });
  sock.on("close", () => { endErr = endErr || new Error("connection closed"); tryFulfill(); });

  const send = (buf: Uint8Array) => new Promise<void>((resolve, reject) => {
    // Node's socket.write returns false on backpressure; wait for 'drain' before resolving.
    const ok = sock.write(buf, (err) => err ? reject(err) : undefined);
    if (ok) resolve();
    else sock.once("drain", () => resolve());
  });

  const readBytes = (n: number): Promise<Uint8Array> => new Promise<Uint8Array>((resolve, reject) => {
    if (waiter) return reject(new Error("concurrent read"));
    waiter = { n, resolve, reject };
    tryFulfill();
  });

  const readJSON = async <T>(): Promise<T> => {
    const hdr = await readBytes(4);
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 4);
    const n = dv.getUint32(0, false);
    if (n > 16 * 1024 * 1024) throw new Error(`oversized JSON ${n}`);
    const body = await readBytes(n);
    return JSON.parse(new TextDecoder().decode(body)) as T;
  };

  // Idle-timeout protection.
  const timer = setTimeout(() => { if (!sock.destroyed) sock.destroy(new Error("idle timeout")); }, timeoutMs);
  sock.on("close", () => clearTimeout(timer));

  return {
    send,
    readBytes,
    readJSON,
    close: () => { try { sock.end(); } catch {} },
  };
}

async function rpcJSON<T>(ip: string, body: any, timeoutMs: number): Promise<T> {
  const sess = await openSession(ip, timeoutMs);
  try {
    await sess.send(jsonHeader(body));
    return await sess.readJSON<T>();
  } finally {
    sess.close();
  }
}
