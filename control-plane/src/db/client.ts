import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const url = process.env.DATABASE_URL ?? 'postgres://daytonah_admin:devpass_change_me@127.0.0.1:5432/daytonah';

export const sql = postgres(url, { max: 20, idle_timeout: 30 });
export const db = drizzle(sql, { schema });
