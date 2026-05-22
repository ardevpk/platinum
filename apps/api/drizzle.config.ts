import { defineConfig } from 'drizzle-kit';

if (!process.env.DATABASE_URL) {
  // Fail loud — drizzle-kit silently using a dev fallback was an audit
  // finding (operator on the wrong DB, or running migrations against
  // production with a default password they assumed wasn't real).
  // Read /etc/dnah/postgres-password if you ran infra/01-bootstrap.sh:
  //   DATABASE_URL=postgres://platinum_admin:$(sudo cat /etc/dnah/postgres-password)@127.0.0.1:5432/platinum
  //   bunx drizzle-kit push
  console.error('[drizzle] DATABASE_URL is required. See apps/api/drizzle.config.ts for the format.');
  process.exit(2);
}

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle/migrations',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL },
});
