// A second control-plane process for live.crossproc.int.test.ts: the preview gateway's relay
// (liveRelay.ts) in front of one guest's CDP proxy, learning of handoffs only as every process
// but the one that starts them does, from its poll of region_state (DATABASE_URL). It holds the
// agent's connection.
//
//   GUEST_PORT   the guest's CDP proxy on 127.0.0.1
//
// Prints `READY <port>` once it serves, then `GATE <sandbox> <handoff> <epoch ms>` the moment its
// relay first holds a handoff, and `UNGATE <sandbox> <epoch ms>` when it lets go.

import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, tagCdpSocket } from './liveRelay';

const guestPort = Number(process.env.GUEST_PORT);
const out = (line: string) => process.stdout.write(`${line}\n`);

const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const sbx = new URL(req.url).searchParams.get('sbx')!;
    const data: any = { kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    await tagCdpSocket(data);
    try {
      data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guestPort, pathAndQs: '/', headers: {} },
        { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    } catch (e: any) {
      return new Response('edge refused the upgrade', { status: e?.status ?? 502 });
    }
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) { ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws); },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

// What this process's relay holds, as it changes (its poll is the only way it learns).
const known = new Map<string, string>();
setInterval(() => {
  for (const [sbx, r] of _test.gates) if (known.get(sbx) !== r.id) { known.set(sbx, r.id); out(`GATE ${sbx} ${r.id} ${Date.now()}`); }
  for (const sbx of [...known.keys()]) if (!_test.gates.has(sbx)) { known.delete(sbx); out(`UNGATE ${sbx} ${Date.now()}`); }
}, 1);

out(`READY ${cp.port}`);
