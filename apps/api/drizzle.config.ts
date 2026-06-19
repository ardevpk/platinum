import { defineConfig } from 'drizzle-kit';

if (!process.env.DATABASE_URL) {
  // Fail loud — drizzle-kit silently using a dev fallback was an audit
  // finding (operator on the wrong DB, or running migrations against
  // production with a default password they assumed wasn't real).
  // Read /etc/platinum/postgres-password if you ran infra/01-bootstrap.sh:
  //   DATABASE_URL=postgres://platinum_admin:$(sudo cat /etc/platinum/postgres-password)@127.0.0.1:5432/platinum
  //   bun src/db/migrate.ts   (apply) | bunx drizzle-kit generate (author)
  console.error('[drizzle] DATABASE_URL is required. See apps/api/drizzle.config.ts for the format.');
  process.exit(2);
}

export default defineConfig({
  // Both schema files: app tables (db/schema.ts) reference Better-Auth tables
  // (auth/schema.ts) via FK. drizzle-kit must see both or the generated
  // migration emits FKs to bauth_* without ever creating them — fails on a
  // fresh DB (it only "worked" under push because bauth tables were hand-run
  // first). One source of truth = both files.
  schema: ['./src/db/schema.ts', './src/auth/schema.ts'],
  out: './drizzle/migrations',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL },
});
