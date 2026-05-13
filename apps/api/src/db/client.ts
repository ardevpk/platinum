import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const DEFAULT_URL = 'postgres://daytonah_admin:devpass_change_me@127.0.0.1:5432/daytonah';
const url = process.env.DATABASE_URL ?? DEFAULT_URL;
if (process.env.DNAH_PRODUCTION === '1' && url === DEFAULT_URL) {
  throw new Error('refusing to start: DATABASE_URL still has the dev "devpass_change_me" placeholder but DNAH_PRODUCTION=1');
}

// max=64 — at 50-concurrent /sandboxes load each in-flight request needs ~2 connections
// (warm-claim SELECT FOR UPDATE + INSERT + capacity UPDATE). 20 was too tight under
// burst load. 64 gives headroom on a 60GB box.
export const sql = postgres(url, { max: 64, idle_timeout: 30 });
export const db = drizzle(sql, { schema });
