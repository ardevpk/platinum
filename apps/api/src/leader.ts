// Singleton-worker leader election.
//
// The reconciler / billing+status samplers / webhook-retry loop must run on
// exactly ONE control-plane process. Running two — a future HA pair, OR the
// brief overlap during a deploy when the old and new CP both live — would
// double-reap sandboxes, double-bill, and double-sample. A session-level
// Postgres advisory lock on a dedicated connection elects the leader: whoever
// holds it runs the workers; a standby blocks on acquire and takes over when
// the leader's connection drops (process death → lock auto-releases). The HTTP
// server runs on EVERY CP regardless — only these background loops gate on it.
//
// Fail-OPEN: if the lock machinery errors (DB blip, etc.) we start the workers
// anyway — a stalled reconciler (no reaping → capacity leaks, stuck rows) is a
// worse outcome than one cycle of double-execution. With a single CP the lock
// acquires instantly, so this is a no-op today and the HA-safety is latent.
import postgres from 'postgres';
import { url } from './db/client';

const LEADER_KEY = 0x70746c64; // ascii 'ptld'

export function runAsLeader(start: () => void): void {
  let started = false;
  const go = () => { if (!started) { started = true; start(); } };
  (async () => {
    try {
      const lock = postgres(url, {
        max: 1, idle_timeout: 0, connect_timeout: 10,
        connection: { application_name: `platinum-cp-leader-${process.pid}` } as any,
      });
      console.log('[leader] waiting for leadership lock…');
      await lock`SELECT pg_advisory_lock(${LEADER_KEY})`;   // blocks until acquired
      console.log('[leader] acquired — this CP runs the singleton workers');
      go();
      // Keepalive so an idle NAT/PG timeout can't silently drop the lock conn.
      setInterval(() => { lock`SELECT 1`.catch((e) => console.warn(`[leader] keepalive: ${e?.message}`)); }, 30_000).unref();
    } catch (e: any) {
      console.error(`[leader] election failed (${e?.message ?? e}); starting workers anyway (fail-open)`);
      go();
    }
  })();
}
