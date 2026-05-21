// SDK smoke test against the live host (or local control plane).
// Run with: AEC_API_URL=http://51.159.202.231:3000 AEC_TOKEN=... bun test
import { describe, test, expect } from 'bun:test';
import { AegentCloud } from '../src/index';

const apiUrl = process.env.AEC_API_URL ?? 'http://127.0.0.1:3000';
const token  = process.env.AEC_TOKEN ?? 'dev_admin_token_change_me';
const tpl    = process.env.AEC_TEMPLATE ?? 'dnah-base';

describe('AegentCloud SDK e2e', () => {
  const dn = new AegentCloud({ apiUrl, token });

  test('health', async () => {
    const r = await dn.health.check();
    expect(r.status).toBe('ok');
  });

  test('sandbox lifecycle: create → running → exec → expose → delete', async () => {
    const sbx = await dn.sandboxes.create({ template: tpl, ram_mb: 768 });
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
    await sbx.sh('echo via-sdk > /tmp/index.html; cd /tmp; nohup python3 -m http.server 8000 >/tmp/srv.log 2>&1 &  sleep 0.6');
    const exp = await sbx.expose(8000);
    expect(exp.url).toContain('-' + sbx.id.replace(/^sbx_/, '').toLowerCase() + '.');

    const body = await fetch(exp.url).then(r => r.text());
    expect(body).toContain('via-sdk');

    await sbx.delete();
  }, 60_000);
});
