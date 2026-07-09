// TypeScript SDK golden-path smoke test against a live control plane.
//
//   PT_API_URL=http://127.0.0.1:3002 PT_TOKEN=<admin-or-pt_live> \
//     bun verify/sdk-smoke.ts
//
// Exercises the surface end-to-end: create -> waitRunning -> sh -> runCode ->
// files.write/read -> expose -> get/list -> delete. Mirrors verify/sdk_smoke.py
// so the two SDKs can be diffed for behavioral parity.
import { Platinum } from '../packages/sdk-ts/src/index';

const TEMPLATE = process.env.PT_TEMPLATE ?? 'pt-base';
const API = process.env.PT_API_URL ?? 'http://127.0.0.1:3002';
const TOKEN = process.env.PT_TOKEN;
if (!TOKEN) { console.error('PT_TOKEN required'); process.exit(2); }

const dn = new Platinum({ apiUrl: API, token: TOKEN });
let id: string | undefined;

async function main() {
  console.log('health:', await dn.health.check());

  const sbx = await dn.sandboxes.create(
    { template: TEMPLATE, ram_mb: 512 },
    { waitForRunning: true, waitTimeoutMs: 120_000 },
  );
  id = sbx.id;
  console.log(`created ${sbx.id} (warm=${sbx.warm})`);

  const st = await sbx.refresh();
  if (st.state !== 'running') throw new Error(`state ${st.state}`);
  console.log('state:', st.state, 'host:', st.hostId);

  const r = await sbx.sh('echo pt-smoke-$((1+1))');
  if (!r.stdout.includes('pt-smoke-2')) throw new Error(`sh: ${r.stdout}`);
  console.log('sh:', r.stdout.trim());

  const rc = await sbx.runCode('print(6*7)', { lang: 'python' });
  console.log('runCode exit:', rc.exit_code, 'out:', (rc.stdout || rc.stderr).trim().slice(0, 60));

  await sbx.files.write('/tmp/smoke.txt', 'hello-from-ts\n');
  const back = await sbx.files.read('/tmp/smoke.txt');
  const text = new TextDecoder().decode(back);
  if (text !== 'hello-from-ts\n') throw new Error(`files.read: ${text}`);
  console.log('files.read:', text.trim());

  const entries = await sbx.files.list('/tmp');
  if (!entries.some((e) => e.name === 'smoke.txt')) throw new Error('files.list missing smoke.txt');
  console.log('files.list /tmp:', entries.map((e) => e.name).slice(0, 5));

  const exp = await sbx.expose(8000);
  if (!exp.url) throw new Error('expose: no url');
  console.log('expose:', exp.url);

  const got = await dn.sandboxes.get(sbx.id);
  if (got.id !== sbx.id) throw new Error('get mismatch');

  const lst = await dn.sandboxes.list({ limit: 5 });
  if (typeof lst.total !== 'number') throw new Error('list shape');
  console.log('list: total', lst.total);

  console.log('PASS (ts)');
}

main()
  .catch((e) => { console.error('FAIL (ts):', e?.message ?? e); process.exitCode = 1; })
  .finally(async () => {
    if (id) {
      try { await dn.sandboxes.delete(id); console.log('cleaned up', id); }
      catch (e: any) { console.error('cleanup failed for', id, e?.message ?? e); }
    }
  });
