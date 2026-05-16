// Persistent shell sessions. Equivalent to Daytona's POST /process/session +
// /process/session/{id}/exec. Each session has a stable cwd that survives
// between exec calls; env vars come from the parent sandbox.
//
// We don't keep a long-lived bash process per session (would need invm-agent
// changes + dangling-process cleanup). Instead the cwd is captured on each
// exec via `cd "$cwd" && eval "$cmd"; printf "\0DNAH_CWD=%s" "$PWD"`. The
// magic terminator gets parsed out of the response and saved to the row.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes, sessions, sessionCommands } from '../db/schema';
import { eq, and, desc, sql as sqlExpr } from 'drizzle-orm';
import { execInvm } from '../invmAgent';
import type { AuthCtx } from '../auth';

const CWD_MARK = '__DNAH_CWD=';

async function loadSession(c: any, sid: string) {
  const auth = c.get('auth');
  const sbxId = c.req.param('id');
  const [sess] = await db.select().from(sessions).where(eq(sessions.id, sid)).limit(1);
  if (!sess || sess.sandboxId !== sbxId) return null;
  const [sbx] = await db.select().from(sandboxes).where(and(
    eq(sandboxes.id, sbxId),
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
  )).limit(1);
  if (!sbx || sbx.deletedAt) return null;
  if (sbx.state !== 'running' || !sbx.internalIp) return null;
  // Bump the auto-stop timer — using a persistent shell session IS activity,
  // even when the user happens to be running short polls between keystrokes.
  db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${sbxId}`).catch(() => {});
  return { sess, sbx };
}

export const sessionsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({ cwd: z.string().default('/root') }).parse(await c.req.json().catch(() => ({})));
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'sandbox not found' }, 404);
    const sid = `sess_${ulid()}`;
    await db.insert(sessions).values({ id: sid, sandboxId: id, cwd: body.cwd });
    return c.json({ id: sid, sandbox_id: id, cwd: body.cwd }, 201);
  })

  .get('/', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // Owner-check the parent sandbox first. Without this org A could enumerate
    // org B's session ids by guessing sbx_*.
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'sandbox not found' }, 404);
    const rows = await db.select().from(sessions).where(eq(sessions.sandboxId, id)).orderBy(desc(sessions.createdAt));
    return c.json(rows);
  })

  .get('/:sid', async (c) => {
    const r = await loadSession(c, c.req.param('sid'));
    if (!r) return c.json({ error: 'session not found' }, 404);
    return c.json(r.sess);
  })

  .delete('/:sid', async (c) => {
    const sid = c.req.param('sid');
    // Same scope check the other handlers use — without this, anyone with a
    // valid session id could nuke shells in sandboxes they don't own.
    const r = await loadSession(c, sid);
    if (!r) return c.json({ error: 'session not found' }, 404);
    await db.delete(sessionCommands).where(eq(sessionCommands.sessionId, sid));
    await db.delete(sessions).where(eq(sessions.id, sid));
    return c.json({ ok: true });
  })

  .post('/:sid/exec', async (c) => {
    const sid = c.req.param('sid');
    const body = z.object({
      cmd: z.string().min(1),
      timeout_ms: z.number().int().min(100).max(300000).default(60000),
    }).parse(await c.req.json());
    const r = await loadSession(c, sid);
    if (!r) return c.json({ error: 'session or sandbox not available' }, 404);

    // Wrap user command so the post-run cwd comes back encoded with a magic
    // marker. cd to the session's cwd, eval the user cmd, then print marker.
    // Marker is on stderr so it never collides with the user's stdout.
    const cmdId = `cmd_${ulid()}`;
    await db.insert(sessionCommands).values({ id: cmdId, sessionId: sid, cmd: body.cmd });
    // Do NOT wrap user cmd in a subshell — cd inside () doesn't reach the outer
    // PWD. Single-line, ';'-separated form keeps the argv free of embedded
    // newlines, which Go's exec.Command rejected as EINVAL on the in-VM side.
    // User cmd is passed via env, then `eval`-d inside the wrap.
    const wrapped =
      `cd ${shesc(r.sess.cwd)} 2>/dev/null || cd /; ` +
      `eval "$DNAH_USER_CMD"; rc=$?; ` +
      `printf "${CWD_MARK}%s\\n" "$PWD" >&2; ` +
      `exit $rc`;
    // Pass user cmd via env so the wrap stays single-line. Embedding multi-line
    // user code directly in an argv entry made execve return EINVAL on the
    // in-VM Go side.
    //
    // Inject sandbox.envVars too — same DX gap as /exec used to have. Validate
    // key shape (env(1) parses bare K=V; bad keys silently get dropped). The
    // `--` end-of-options sentinel keeps user-supplied values starting with `-`
    // from being treated as env(1) flags.
    const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
    const envArgs: string[] = ['env', '--', `DNAH_USER_CMD=${body.cmd}`];
    const ev = (r.sbx as any).envVars as Record<string, string> | undefined;
    if (ev && Object.keys(ev).length) {
      for (const [k, v] of Object.entries(ev)) {
        if (!ENV_KEY_RE.test(k)) return c.json({ error: `invalid env var key: ${k}` }, 400);
        if (typeof v !== 'string')  return c.json({ error: `invalid env var value for ${k}` }, 400);
        envArgs.push(`${k}=${v}`);
      }
    }
    const result = await execInvm(
      r.sbx.id,
      [...envArgs, 'bash', '-lc', wrapped],
      body.timeout_ms,
    );
    let stdout = result.stdout ?? '';
    let stderr = result.stderr ?? '';
    let cwd = r.sess.cwd;
    const idx = stderr.lastIndexOf(CWD_MARK);
    if (idx >= 0) {
      const tail = stderr.slice(idx + CWD_MARK.length);
      const nl = tail.indexOf('\n');
      cwd = (nl >= 0 ? tail.slice(0, nl) : tail).trim();
      stderr = stderr.slice(0, idx);
    }
    if (cwd && cwd !== r.sess.cwd) {
      await db.update(sessions).set({ cwd }).where(eq(sessions.id, sid));
    }
    await db.update(sessionCommands).set({
      stdout, stderr, exitCode: result.exit_code ?? (result.ok ? 0 : 1),
      cwd, finishedAt: new Date(),
    }).where(eq(sessionCommands.id, cmdId));
    return c.json({
      command_id: cmdId,
      stdout, stderr,
      exit_code: result.exit_code ?? (result.ok ? 0 : 1),
      cwd,
    });
  })

  .get('/:sid/commands', async (c) => {
    const sid = c.req.param('sid');
    // Audit fix — historical command stdout/stderr can leak secrets across orgs
    // if not gated. loadSession enforces both session→sandbox and sandbox→org.
    const r = await loadSession(c, sid);
    if (!r) return c.json({ error: 'session not found' }, 404);
    const rows = await db.select().from(sessionCommands).where(eq(sessionCommands.sessionId, sid))
      .orderBy(desc(sessionCommands.createdAt)).limit(100);
    return c.json(rows);
  });

// Shell-escape a string into single-quoted bash form. '/foo bar' → "'/foo bar'".
function shesc(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
