import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const DEFAULT_URL = 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';
export const url = process.env.DATABASE_URL ?? DEFAULT_URL;
if (process.env.PT_PRODUCTION === '1' && url === DEFAULT_URL) {
  throw new Error('refusing to start: DATABASE_URL still has the dev "devpass_change_me" placeholder but PT_PRODUCTION=1');
}

// Pool sizing rationale (research/postgres/04-connection-pooling.md):
//   max:64           — at 50-concurrent /sandboxes load each request needs
//                      ~2 connections. 20 was too tight; 64 gives headroom
//                      on a 60GB box. Override via PT_DB_POOL_MAX.
//   max_lifetime:1800 — cycle each connection every 30 min to free Postgres'
//                       per-connection prepared-statement plan cache. Without
//                       this, sustained-load connections never recycle.
//   connect_timeout:5  — fail fast on DB unreachable; CP returns 503 instead
//                        of hanging Bun's event loop.
//   statement_timeout:30000 — per-session cap on any single query. Bound for
//                             runaway queries (missing index → seq scan). Bg
//                             jobs needing longer can `SET LOCAL statement_timeout=0`.
//   application_name   — shows in pg_stat_activity per CP process.
const poolMax = parseInt(process.env.PT_DB_POOL_MAX ?? '64');
export const sql = postgres(url, {
  max: poolMax,
  idle_timeout: 30,
  max_lifetime: 60 * 30,
  connect_timeout: 5,
  // PlanetScale/PSBouncer (transaction pooler) can't reuse server-side prepared
  // statements across pooled connections — disable them. Harmless on a direct
  // connection (small per-query parse cost). Matches comp's pooler-safe client.
  prepare: false,
  // postgres-js typings expect string|number depending on field; statement_timeout
  // is a numeric PG GUC. Cast through the option bag to dodge the strict-mode mismatch.
  connection: {
    statement_timeout: 30000,
    application_name: `platinum-cp-${process.pid}`,
  } as any,
});
export const db = drizzle(sql, { schema });

// Pool saturation alarm — fires once per minute when the pool is queueing
// or near saturation, so operators see it in journal before users hit 504s.
// `sql.parameters` is active connections; `sql.queue` is the in-process wait
// queue (postgres-js queues requests when max is reached).
if (process.env.PT_DB_POOL_MONITOR !== '0') {
  setInterval(() => {
    const active = (sql as any).parameters?.length ?? 0;
    const queued = (sql as any).queue?.length ?? 0;
    if (queued > 5) {
      console.warn(`[pool] WARN queued=${queued} active=${active}/${poolMax} — pool saturated`);
    } else if (active >= poolMax * 0.9) {
      console.warn(`[pool] high-water active=${active}/${poolMax} queued=${queued}`);
    }
  }, 60_000).unref();
}
