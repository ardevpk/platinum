// SDK smoke test against the live host (or local control plane).
// Run with: PT_API_URL=http://51.159.202.231:3000 PT_TOKEN=... bun test
import { describe, test, expect } from 'bun:test';
import { Platinum } from '../src/index';

const apiUrl = process.env.PT_API_URL ?? 'http://127.0.0.1:3000';
const token  = process.env.PT_TOKEN ?? 'dev_admin_token_change_me';
const tpl    = process.env.PT_TEMPLATE ?? 'pt-base';
const ramMb  = Number(process.env.PT_RAM_MB ?? 768);
const cpu    = Number(process.env.PT_CPU ?? 1);
// Images may already serve something on 8000 (e.g. the kortix daemon) —
// keep the test's throwaway server off the common ports.
const port   = Number(process.env.PT_PORT ?? 8023);

describe('Platinum SDK e2e', () => {
  const dn = new Platinum({ apiUrl, token });

  test('health', async () => {
    const r = await dn.health.check();
    expect(r.status).toBe('ok');
  });

  test('sandbox lifecycle: create → running → exec → expose → delete', async () => {
    const sbx = await dn.sandboxes.create({ template: tpl, cpu, ram_mb: ramMb });
    expect(sbx.id).toMatch(/^sbx_/);

    const state = await sbx.waitRunning({ timeoutMs: 30_000 });
    expect(state.state).toBe('running');
    expect(state.internalIp).toBeTruthy();

    const r = await sbx.exec(['uname', '-a']);
    expect(r.stdout).toContain('Linux');
    expect(r.exit_code).toBe(0);

    const r2 = await sbx.sh('echo aec-sdk-marker; cat /etc/os-release | head -1');
    expect(r2.stdout).toContain('aec-sdk-marker');

    // Start http server then expose
    await sbx.sh(`mkdir -p /srv/sdkt && echo via-sdk > /srv/sdkt/index.html; cd /srv/sdkt; (setsid python3 -m http.server ${port} >/tmp/srv.log 2>&1 &); sleep 1.5`);
    const exp = await sbx.expose(port);
    expect(exp.url).toContain('-' + sbx.id.replace(/^sbx_/, '').toLowerCase() + '.');

    const body = await fetch(exp.url).then(r => r.text());
    expect(body).toContain('via-sdk');

    // files.list must return a real array (regression guard: it used to leak the
    // raw { ok, entries } envelope, so `.map`/iteration broke for every caller).
    await sbx.files.write('/tmp/sdk-list.txt', 'x');
    const entries = await sbx.files.list('/tmp');
    expect(Array.isArray(entries)).toBe(true);
    expect(entries.some((e) => e.name === 'sdk-list.txt')).toBe(true);

    await sbx.delete();
  }, 60_000);
});
