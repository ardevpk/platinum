// Git operations in-sandbox. Matches Daytona's toolbox /git/* surface. We don't
// need an invm-agent op for these — the existing /exec path runs git in the
// guest fine. This module is a thin REST-shaped wrapper that hands credentials
// and arguments to git safely (no shell injection, no creds in logs).
//
// Endpoints (mounted under /v1/sandboxes/:id/git):
//   POST /clone        { url, path, branch?, depth?, username?, password? }
//   GET  /status        ?path=
//   POST /add           { path, files: string[] }
//   POST /commit        { path, message, author_name?, author_email? }
//   POST /push          { path, remote?, branch?, username?, password? }
//   POST /pull          { path, remote?, branch?, username?, password? }
//   GET  /branches      ?path=
//   POST /checkout      { path, ref }
//   GET  /log           ?path=&limit=

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { eq, and, sql as sqlExpr } from 'drizzle-orm';
import { execInvm } from '../invmAgent';
import type { AuthCtx } from '../auth';

async function loadRunning(c: any): Promise<any | Response> {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const [sbx] = await db.select().from(sandboxes).where(and(
    eq(sandboxes.id, id),
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
  )).limit(1);
  if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
  if (sbx.state !== 'running') return c.json({ error: 'not running', state: sbx.state }, 409);
  if (!sbx.internalIp) return c.json({ error: 'no ip' }, 409);
  // Git ops in-sandbox count as activity for ephemeral auto-stop.
  db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${id}`).catch(() => {});
  return sbx;
}

async function runGit(sandboxId: string, argv: string[], timeoutMs = 60000, creds?: { username?: string; password?: string }) {
  // For HTTPS git push/pull/clone we use a one-shot credential helper that echoes
  // the supplied creds. Set GIT_TERMINAL_PROMPT=0 so the cmd never blocks if the
  // remote demands a password we don't have. We pass the credentials via a
  // process env var (not a shell command) so they never appear in /proc cmdline.
  const env = ['GIT_TERMINAL_PROMPT=0', 'GIT_ASKPASS=/usr/bin/true'];
  const wrapped: string[] = ['env', ...env];
  if (creds?.username || creds?.password) {
    const helper = `!f(){ echo username=${shesc(creds.username || '')}; echo password=${shesc(creds.password || '')}; }; f`;
    wrapped.push(`GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=credential.helper`, `GIT_CONFIG_VALUE_0=${helper}`);
  }
  wrapped.push('git', ...argv);
  return execInvm(sandboxId, wrapped, timeoutMs);
}

function shesc(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export const gitRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/clone', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const b = z.object({
      url: z.string().url(), path: z.string(),
      branch: z.string().optional(), depth: z.number().int().positive().optional(),
      // No NUL — git's credential helper interpolates these into a shell
      // string. A NUL would silently truncate the value at the C-string
      // boundary inside argv/env handling.
      username: z.string().refine(s => !s.includes('\x00'), 'no NUL allowed').optional(),
      password: z.string().refine(s => !s.includes('\x00'), 'no NUL allowed').optional(),
    }).parse(await c.req.json());
    const argv: string[] = ['clone'];
    if (b.branch) argv.push('-b', b.branch);
    if (b.depth)  argv.push('--depth', String(b.depth));
    argv.push('--', b.url, b.path);
    const r = await runGit(sbx.id, argv, 300000, { username: b.username, password: b.password });
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '', exit_code: r.exit_code ?? 0 });
  })
  .get('/status', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const path = c.req.query('path') ?? '.';
    const r = await execInvm(sbx.id, ['git', '-C', path, 'status', '--porcelain', '--branch'], 15000);
    return c.json({ ok: r.ok, raw: r.stdout ?? '', stderr: r.stderr ?? '' });
  })
  .post('/add', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const b = z.object({ path: z.string(), files: z.array(z.string()).default(['.']) }).parse(await c.req.json());
    const r = await execInvm(sbx.id, ['git', '-C', b.path, 'add', ...b.files], 30000);
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
  })
  .post('/commit', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const b = z.object({
      path: z.string(), message: z.string().min(1),
      author_name: z.string().optional(), author_email: z.string().optional(),
    }).parse(await c.req.json());
    const argv: string[] = ['-C', b.path];
    if (b.author_name)  argv.push('-c', `user.name=${b.author_name}`);
    if (b.author_email) argv.push('-c', `user.email=${b.author_email}`);
    argv.push('commit', '-m', b.message);
    const r = await execInvm(sbx.id, ['git', ...argv], 30000);
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '', exit_code: r.exit_code ?? 0 });
  })
  .post('/push', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const b = z.object({
      path: z.string(), remote: z.string().default('origin'), branch: z.string().optional(),
      // No NUL — git's credential helper interpolates these into a shell
      // string. A NUL would silently truncate the value at the C-string
      // boundary inside argv/env handling.
      username: z.string().refine(s => !s.includes('\x00'), 'no NUL allowed').optional(),
      password: z.string().refine(s => !s.includes('\x00'), 'no NUL allowed').optional(),
    }).parse(await c.req.json());
    const argv: string[] = ['-C', b.path, 'push', b.remote];
    if (b.branch) argv.push(b.branch);
    const r = await runGit(sbx.id, argv, 120000, { username: b.username, password: b.password });
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '', exit_code: r.exit_code ?? 0 });
  })
  .post('/pull', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const b = z.object({
      path: z.string(), remote: z.string().default('origin'), branch: z.string().optional(),
      // No NUL — git's credential helper interpolates these into a shell
      // string. A NUL would silently truncate the value at the C-string
      // boundary inside argv/env handling.
      username: z.string().refine(s => !s.includes('\x00'), 'no NUL allowed').optional(),
      password: z.string().refine(s => !s.includes('\x00'), 'no NUL allowed').optional(),
    }).parse(await c.req.json());
    const argv: string[] = ['-C', b.path, 'pull', b.remote];
    if (b.branch) argv.push(b.branch);
    const r = await runGit(sbx.id, argv, 120000, { username: b.username, password: b.password });
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '', exit_code: r.exit_code ?? 0 });
  })
  .get('/branches', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const path = c.req.query('path') ?? '.';
    const r = await execInvm(sbx.id, ['git', '-C', path, 'branch', '-a', '--format=%(refname:short)'], 15000);
    return c.json({ ok: r.ok, branches: (r.stdout ?? '').split('\n').map(s => s.trim()).filter(Boolean) });
  })
  .post('/checkout', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const b = z.object({ path: z.string(), ref: z.string() }).parse(await c.req.json());
    const r = await execInvm(sbx.id, ['git', '-C', b.path, 'checkout', b.ref], 30000);
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
  })
  .get('/log', async (c) => {
    const sbx = await loadRunning(c); if (sbx instanceof Response) return sbx;
    const path = c.req.query('path') ?? '.';
    const limit = Math.max(1, Math.min(parseInt(c.req.query('limit') ?? '20') || 20, 200));
    const r = await execInvm(sbx.id, ['git', '-C', path, 'log', `-n${limit}`, '--pretty=format:%H%x1f%an%x1f%ae%x1f%at%x1f%s'], 15000);
    const commits = (r.stdout ?? '').split('\n').filter(Boolean).map(line => {
      const [hash, author, email, ts, ...subjectParts] = line.split('\x1f');
      return { hash, author, email, ts: ts ? new Date(parseInt(ts) * 1000).toISOString() : '', subject: subjectParts.join('\x1f') };
    });
    return c.json({ commits, raw: r.stdout, stderr: r.stderr });
  });
