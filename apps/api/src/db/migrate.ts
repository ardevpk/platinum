// Versioned, expand-only schema migrator. Replaces `drizzle-kit push`
// (diff-and-apply, destructive, untracked) — see UPGRADE.md "cardinal rule".
//
// Applies the committed SQL files in apps/api/drizzle/migrations/ in order,
// tracking what's applied in drizzle.__drizzle_migrations. Safe to run on
// every deploy: already-applied migrations are skipped.
//
// Baseline adoption: production was built with `push` + hand-run SQL, so it
// already has every table the 0000 baseline would CREATE — re-running 0000's
// ADD CONSTRAINT/CREATE INDEX (not IF-NOT-EXISTS) would error. So on a DB that
// is already provisioned but has never been tracked, we INSERT the baseline's
// ledger row WITHOUT executing it, then apply 0001+ normally. A genuinely
// fresh DB (no `sandboxes` table) skips adoption and gets 0000 run in full.
//
//   cd apps/api && DATABASE_URL=… bun src/db/migrate.ts

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import postgres from 'postgres';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../../drizzle/migrations');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('[migrate] DATABASE_URL is required.');
  process.exit(2);
}

// Dedicated short-lived connection — not the app pool. max:1 so the ordered
// migrate runs on one session; no statement_timeout so a large CREATE INDEX
// on a populated table isn't killed mid-flight.
const sql = postgres(url, {
  max: 1,
  idle_timeout: 5,
  // Match the app pool (db/client.ts): PlanetScale's PSBouncer transaction
  // pooler does not keep prepared statements across checkouts, so postgres-js's
  // default prepared-statement protocol errors mid-migration. Plain (unprepared)
  // queries are required — harmless on a direct connection too.
  prepare: false,
  // Silence "schema already exists, skipping" IF-NOT-EXISTS notices so the
  // deploy log shows only the real migrate result.
  onnotice: () => {},
  connection: { application_name: 'platinum-migrate' } as any,
});

async function main() {
  // Sentinel: `sandboxes` exists ⇒ this DB predates versioned migrations and
  // already holds the baseline schema. to_regclass returns NULL when absent.
  const [{ provisioned }] = await sql<{ provisioned: boolean }[]>`
    select to_regclass('public.sandboxes') is not null as provisioned`;

  if (provisioned) {
    // Ensure the ledger exists (drizzle's own DDL), then baseline-mark 0000 if
    // and only if nothing has been recorded yet — i.e. first adoption.
    await sql.unsafe('create schema if not exists drizzle');
    await sql.unsafe(
      'create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)',
    );
    const [{ count }] = await sql<{ count: number }[]>`
      select count(*)::int as count from drizzle.__drizzle_migrations`;
    if (count === 0) {
      const baseline = readMigrationFiles({ migrationsFolder })[0];
      if (!baseline) throw new Error('no baseline migration found to adopt');
      await sql`insert into drizzle.__drizzle_migrations (hash, created_at)
                values (${baseline.hash}, ${baseline.folderMillis})`;
      console.log(`[migrate] adopted existing DB: baselined ${baseline.hash.slice(0, 12)} without re-running it`);
    }
  }

  const db = drizzle(sql);
  await migrate(db, { migrationsFolder });
  console.log('[migrate] up to date');
}

main()
  .then(() => sql.end({ timeout: 5 }))
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error('[migrate] FAILED:', err?.message ?? err);
    await sql.end({ timeout: 5 }).catch(() => {});
    process.exit(1);
  });
