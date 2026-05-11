// Direct TCP client to the in-VM agent (TCP :18047 inside the sandbox).
// Bypasses the host_commands queue for synchronous ops — sub-50ms exec.
//
// Wire protocol (matches invm-agent/main.go):
//   request:  4-byte big-endian length || JSON body
//   response: 4-byte big-endian length || JSON body

const GUEST_PORT = 18047;

type ExecResult = { ok: boolean; stdout?: string; stderr?: string; exit_code?: number; error?: string };

export async function execInvm(ip: string, cmd: string[], timeoutMs = 30000): Promise<ExecResult> {
  return await rpc(ip, { op: "exec", cmd, timeout_ms: timeoutMs }, timeoutMs + 2000);
}

export async function pingInvm(ip: string, timeoutMs = 1000): Promise<boolean> {
  try {
    const r = await rpc<{ ok: boolean }>(ip, { op: "ping" }, timeoutMs);
    return !!r.ok;
  } catch { return false; }
}

async function rpc<R = any>(ip: string, body: any, timeoutMs: number): Promise<R> {
  const payload = new TextEncoder().encode(JSON.stringify(body));
  const hdr = new Uint8Array(4);
  new DataView(hdr.buffer).setUint32(0, payload.length, false); // big-endian

  let resolveRpc!: (r: R) => void;
  let rejectRpc!: (e: Error) => void;
  const done = new Promise<R>((res, rej) => { resolveRpc = res; rejectRpc = rej; });

  let recvBuf = new Uint8Array(0);
  const append = (chunk: Uint8Array) => {
    const merged = new Uint8Array(recvBuf.length + chunk.length);
    merged.set(recvBuf, 0); merged.set(chunk, recvBuf.length);
    recvBuf = merged;
  };

  const socket = await Bun.connect({
    hostname: ip,
    port: GUEST_PORT,
    socket: {
      data(_sock, data) {
        append(data);
        if (recvBuf.length < 4) return;
        const n = new DataView(recvBuf.buffer, recvBuf.byteOffset, 4).getUint32(0, false);
        if (recvBuf.length < 4 + n) return;
        try {
          const body = JSON.parse(new TextDecoder().decode(recvBuf.subarray(4, 4 + n)));
          resolveRpc(body as R);
        } catch (e: any) { rejectRpc(e); }
        _sock.end();
      },
      error(_sock, err) { rejectRpc(err); },
      close() { /* noop */ },
    },
  });

  socket.write(hdr);
  socket.write(payload);

  const timer = setTimeout(() => rejectRpc(new Error(`invm rpc timeout after ${timeoutMs}ms`)), timeoutMs);
  try { return await done; } finally { clearTimeout(timer); }
}
