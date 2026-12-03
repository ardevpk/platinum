// The in-guest release step (profileArchiveGuest.ts releaseHoldCmd), run for real: after a
// capture whose exec failed, it ends a capture still running and continues a supervisor shell
// that capture left stopped. The two are stand-ins with the same command lines; nothing else on
// the machine matches them. Linux only.

import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { releaseHoldCmd } from './profileArchiveGuest';

const procs: ChildProcess[] = [];
afterAll(() => { for (const p of procs) { try { process.kill(p.pid!, 'SIGKILL'); } catch {} } });
const state = (pid: number) => { try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2)[0]; } catch { return 'gone'; } };

test.skipIf(process.platform !== 'linux')('a failed capture\'s release continues the stopped supervisor and ends the capture', async () => {
  // bash's exec -a names the process: /proc/<pid>/cmdline then reads as the real ones do.
  const sup = spawn('bash', ['-c', 'exec -a "sh -c exec >>/var/log/pt-app.log 2>&1" sleep 300'], { stdio: 'ignore' });
  const cap = spawn('bash', ['-c', 'exec -a "node -e <script> archive-capture" sleep 300'], { stdio: 'ignore' });
  procs.push(sup, cap);
  await Bun.sleep(200);
  process.kill(sup.pid!, 'SIGSTOP');
  await Bun.sleep(100);
  expect(state(sup.pid!)).toBe('T');
  const [cmd, ...args] = releaseHoldCmd();
  expect(spawnSync(cmd, args).status).toBe(0);
  await Bun.sleep(200);
  expect(state(sup.pid!)).toBe('S');
  expect(['gone', 'Z']).toContain(state(cap.pid!));
});
