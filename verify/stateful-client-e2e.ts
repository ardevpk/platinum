/**
 * Stateful-template client e2e — the GENERIC tenant flow, zero kortix anywhere.
 *
 * Proves the two-layer recipe (docs/stateful-templates.md) end-to-end against
 * a real cluster, exactly as a future client would drive it:
 *
 *   1. /from-build with capture:'stateful' (tiny python app image)
 *   2. background bake → warm forks: MEMORY survives (the captured process is
 *      older than the sandbox and IDENTICAL across forks), ENV is replaced
 *      per-sandbox (/etc/dnah-env contract), multi-host coverage
 *   3. template still acts like any other: cold boot via skipWarmPool,
 *      off-shape create falls back cold, stop→start, delete
 *   4. /derive layering: capture_env reaches the builder process
 *   5. no-junk guarantee: an impossible capture condition NEVER snapshots and
 *      3-strikes the template to 'failed'
 *
 * Run:  PT_API=https://api.platinum.dev PT_KEY=pt_live_... bun verify/stateful-client-e2e.ts
 * Keeps ≤8 concurrent sandboxes (load-test rule) and cleans up everything.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API = process.env.PT_API ?? 'https://api.platinum.dev';
const KEY = process.env.PT_KEY ?? '';
if (!KEY) { console.error('PT_KEY required'); process.exit(1); }
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const RUN = Date.now().toString(36).slice(-6);
const NAME = `sce2e-${RUN}`;

let pass = 0, fail = 0;
const ok = (cond: boolean, label: string, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label} ${detail}`); }
};
const j = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(`${API}${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const text = await r.text();
  let body: any = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body };
};
const exec = async (id: string, cmd: string, tmoMs = 20000) => {
  const r = await j(`/v1/sandboxes/${id}/exec`, { method: 'POST', body: JSON.stringify({ cmd: ['sh', '-lc', cmd] }) });
  return (r.body?.result?.stdout ?? '') as string;
};
const info = async (id: string): Promise<any> => {
  // python urllib, not curl — slim images don't ship curl (and that's the
  // realistic client case this harness exists to represent).
  const out = await exec(id,
    `python3 -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8080/info',timeout=3).read().decode())"`);
  try { return JSON.parse(out); } catch { return null; }
};
const del = async (id: string) => j(`/v1/sandboxes/${id}`, { method: 'DELETE' }).catch(() => null);
const made: string[] = [];
const create = async (envMarker: string, extra: Record<string, unknown> = {}, tplName = NAME) => {
  const t0 = Date.now();
  const r = await j(`/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000`, {
    method: 'POST',
    body: JSON.stringify({ template: tplName, cpu: 1, ram_mb: 512, disk_gb: 2, envVars: { MARKER: envMarker }, ...extra }),
  });
  const ms = Date.now() - t0;
  if (r.body?.id) made.push(r.body.id);
  return { id: r.body?.id as string | undefined, hostId: r.body?.host_id as string | undefined, state: r.body?.state, ms, raw: r };
};

// ── The client app: records process birth + capture-time env; serves both
//    alongside the LIVE /etc/dnah-env marker so env-replace is observable. ──
const APP_PY = `
import http.server, json, os, time, re
PROC_STARTED = time.time()
PROC_MARKER = os.environ.get('MARKER', '')
def live_marker():
    try:
        m = re.search(r'^MARKER=(.*)$', open('/etc/dnah-env').read(), re.M)
        return m.group(1) if m else ''
    except Exception:
        return ''
class HInfo(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({'proc_started': PROC_STARTED, 'proc_marker': PROC_MARKER,
                           'live_marker': live_marker(), 'now': time.time()}).encode()
        self.send_response(200); self.send_header('Content-Type','application/json')
        self.send_header('Content-Length', str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
srv = http.server.HTTPServer(('0.0.0.0', 8080), HInfo)
open('/run/app-ready','w').write('1')
srv.serve_forever()
`;
const DOCKERFILE = `FROM python:3.12-slim
COPY app.py /app.py
ENTRYPOINT ["python3", "/app.py"]
`;

console.log(`\n══ stateful-client e2e (${NAME}) against ${API} ══`);

// ── Phase 1: build a stateful base template via the public client flow ──────
console.log('\n[1] /from-build with capture=stateful');
const ctxDir = mkdtempSync(join(tmpdir(), 'sce2e-'));
writeFileSync(join(ctxDir, 'app.py'), APP_PY);
writeFileSync(join(ctxDir, 'Dockerfile'), DOCKERFILE);
const tarPath = join(ctxDir, 'ctx.tar.gz');
await Bun.$`tar -czf ${tarPath} -C ${ctxDir} Dockerfile app.py`.quiet();
const pres = await j('/v1/templates/from-build/presign', { method: 'POST', body: '{}' });
ok(pres.status === 200 && pres.body?.upload_url, 'presign');
const up = await fetch(pres.body.upload_url, { method: 'PUT', body: Bun.file(tarPath) });
ok(up.ok, 'context upload');
const fb = await j('/v1/templates/from-build', {
  method: 'POST',
  body: JSON.stringify({
    name: NAME, context_s3_key: pres.body.context_s3_key, size_mb: 1024,
    default_cpu: 1, default_ram_mb: 512, default_disk_gb: 2,
    capture: 'stateful',
    // cmd form: the http form probes by exec'ing curl INSIDE the guest, which
    // slim images don't have (proven live: 3 aborted captures -> template
    // 'failed', exactly the no-junk guarantee). The app touches /run/app-ready
    // after binding, so this is an equivalent readiness signal.
    capture_condition: { cmd: 'test -f /run/app-ready', timeoutSec: 120 },
  }),
});
ok(fb.status === 201 || fb.status === 202, 'from-build accepted', JSON.stringify(fb.body).slice(0, 120));
const tplId = fb.body?.id as string;
let st = 'building';
const tBuild = Date.now();
while (st === 'building' && Date.now() - tBuild < 8 * 60_000) {
  await Bun.sleep(5000);
  st = (await j(`/v1/templates/${tplId}`)).body?.state ?? '?';
}
ok(st === 'ready', `template ready (${((Date.now() - tBuild) / 1000) | 0}s)`, `state=${st}`);
if (st !== 'ready') { console.log('build failed — aborting'); process.exit(1); }

// ── Phase 2: wait for the warm bake (detect via a probe fork) ───────────────
console.log('\n[2] background bake → warm detection');
let capturedProcStart = 0;
const tBake = Date.now();
while (Date.now() - tBake < 6 * 60_000) {
  await Bun.sleep(15_000);
  const p = await create('probe', {});
  if (!p.id) continue;
  const inf = await info(p.id);
  await del(p.id);
  if (inf) {
    const procAgeMs = (inf.now - inf.proc_started) * 1000;
    if (procAgeMs > p.ms + 5_000) { capturedProcStart = inf.proc_started; break; }  // process predates the sandbox → warm
  }
}
ok(capturedProcStart > 0, `warm forks active (bake ≤ ${((Date.now() - tBake) / 1000) | 0}s incl probe cadence)`);

// ── Phase 3: 6 concurrent forks — memory + env-replace + multi-host ─────────
console.log('\n[3] 6 concurrent forks: memory survives, env replaced, multi-host');
const forks = await Promise.all(Array.from({ length: 6 }, (_, i) => create(`m-${RUN}-${i}`)));
const infos = await Promise.all(forks.map(f => f.id ? info(f.id) : null));
ok(forks.every(f => f.id && f.state === 'running'), 'all 6 created+running',
   forks.map(f => f.state).join(','));
const createMs = forks.map(f => f.ms).sort((a, b) => a - b);
console.log(`    create→running ms: [${createMs.join(', ')}]`);
ok(createMs[Math.floor(createMs.length / 2)] < 3000, 'median create <3s', `median=${createMs[3]}ms`);
const warmInfos = infos.filter(Boolean) as any[];
ok(warmInfos.length === 6, 'all forks serve /info');
// Memory proof, multi-host aware: every host bakes its OWN snapshot (own
// builder process), so forks share proc_started PER HOST — and every fork's
// process must predate the fork itself.
const byHost = new Map<string, Set<string>>();
forks.forEach((f, i) => {
  if (!f.hostId || !infos[i]) return;
  if (!byHost.has(f.hostId)) byHost.set(f.hostId, new Set());
  byHost.get(f.hostId)!.add(infos[i].proc_started.toFixed(3));
});
ok([...byHost.values()].every(set => set.size === 1),
   'forks share the captured process PER HOST (memory restore proof)',
   [...byHost.entries()].map(([h, s]) => `${h.slice(-6)}:${s.size}`).join(' '));
ok(warmInfos.every((x, i) => (x.now - x.proc_started) * 1000 > forks[infos.indexOf(x)].ms + 5_000),
   'every captured process predates its sandbox');
ok(infos.every((x, i) => x?.live_marker === `m-${RUN}-${i}`),
   'env REPLACED per sandbox (/etc/dnah-env live)', infos.map(x => x?.live_marker).join(','));
ok(warmInfos.every(x => x.proc_marker === ''), 'capture-time process env unchanged (documented semantics)');
const hostSet = new Set(forks.map(f => f.hostId).filter(Boolean));
ok(hostSet.size >= 2, `multi-host warm coverage (${hostSet.size} hosts)`, [...hostSet].join(','));

// ── Phase 4: template still acts like any other ──────────────────────────────
console.log('\n[4] cold fallback + off-shape + lifecycle');
for (const f of forks.slice(0, 4)) if (f.id) await del(f.id);   // keep ≤8 in flight
const cold = await create('cold-1', { skipWarmPool: true });
// Cold boots start the app from scratch — give python a moment to bind.
let coldInf: any = null;
for (let i = 0; i < 15 && !coldInf && cold.id; i++) { coldInf = await info(cold.id); if (!coldInf) await Bun.sleep(2000); }
ok(!!coldInf && (coldInf.now - coldInf.proc_started) * 1000 < cold.ms + 10_000,
   'skipWarmPool=true cold-boots a FRESH process and works', JSON.stringify(coldInf)?.slice(0, 80));
const big = await create('big-1', { cpu: 2, ram_mb: 1024 });
let bigInf: any = null;
for (let i = 0; i < 15 && !bigInf && big.id; i++) { bigInf = await info(big.id); if (!bigInf) await Bun.sleep(2000); }
ok(!!bigInf && (bigInf.now - bigInf.proc_started) * 1000 < big.ms + 10_000,
   'off-shape (2c/1g) falls back cold and works');
const lc = forks[4];
if (lc.id) {
  await j(`/v1/sandboxes/${lc.id}/stop`, { method: 'POST' });
  let s = '';
  for (let i = 0; i < 40 && s !== 'stopped'; i++) { await Bun.sleep(1000); s = (await j(`/v1/sandboxes/${lc.id}`)).body?.state; }
  await j(`/v1/sandboxes/${lc.id}/start`, { method: 'POST' });
  for (let i = 0; i < 60 && s !== 'running'; i++) { await Bun.sleep(1000); s = (await j(`/v1/sandboxes/${lc.id}`)).body?.state; }
  let lcOk = false;
  for (let i = 0; i < 20 && !lcOk; i++) { lcOk = !!(await info(lc.id)); if (!lcOk) await Bun.sleep(2000); }
  ok(lcOk, 'fork survives stop→start (disk-first lifecycle)');
}

// ── Phase 5: derive layering — capture_env reaches the builder ───────────────
console.log('\n[5] /derive with capture_env');
const dv = await j(`/v1/templates/${tplId}/derive`, {
  method: 'POST',
  body: JSON.stringify({
    name: `${NAME}-seed`,
    capture_condition: { cmd: 'test -f /run/app-ready', timeoutSec: 120 },
    capture_env: { MARKER: 'seed-baked' },
  }),
});
ok(dv.status === 201, 'derive accepted', JSON.stringify(dv.body).slice(0, 100));
let seedWarm: any = null;
const tSeed = Date.now();
while (Date.now() - tSeed < 5 * 60_000 && !seedWarm) {
  await Bun.sleep(15_000);
  const p = await create('seedfork', {}, `${NAME}-seed`);
  if (!p.id) continue;
  const inf = await info(p.id);
  if (inf && (inf.now - inf.proc_started) * 1000 > p.ms + 5_000) seedWarm = { inf, ms: p.ms, id: p.id };
  else if (p.id) await del(p.id);
}
ok(!!seedWarm, `seed bake + warm fork (${((Date.now() - tSeed) / 1000) | 0}s)`);
ok(seedWarm?.inf?.proc_marker === 'seed-baked', 'capture_env reached the BUILDER process', seedWarm?.inf?.proc_marker);
ok(seedWarm?.inf?.live_marker === 'seedfork', 'fork still gets its own env over the seed env');
if (seedWarm?.id) await del(seedWarm.id);

// ── Phase 6: no-junk guarantee — impossible condition NEVER snapshots ────────
console.log('\n[6] impossible capture condition → failed template, no snapshot');
const bad = await j(`/v1/templates/${tplId}/derive`, {
  method: 'POST',
  body: JSON.stringify({ name: `${NAME}-doomed`, capture_condition: { cmd: 'false', timeoutSec: 15 } }),
});
const badId = bad.body?.id as string;
let badState = 'ready';
const tBad = Date.now();
while (badState === 'ready' && Date.now() - tBad < 8 * 60_000) {
  await Bun.sleep(20_000);
  badState = (await j(`/v1/templates/${badId}`)).body?.state ?? '?';
}
ok(badState === 'failed', `doomed seed 3-striked to failed (${((Date.now() - tBad) / 1000) | 0}s)`, `state=${badState}`);

// ── Phase 7: teardown — delete everything, cascade check ────────────────────
console.log('\n[7] cleanup + cascade');
for (const id of made) await del(id);
await Bun.sleep(8000);   // let host-agents reap before in-use check
let delTpl = await j(`/v1/templates/${tplId}`, { method: 'DELETE' });
for (let i = 0; i < 10 && delTpl.status === 409; i++) { await Bun.sleep(5000); delTpl = await j(`/v1/templates/${tplId}`, { method: 'DELETE' }); }
ok(delTpl.status === 200, 'base template deleted', JSON.stringify(delTpl.body).slice(0, 100));
ok((delTpl.body?.derived_deprecated ?? 0) >= 1, `cascade deprecated ${delTpl.body?.derived_deprecated} derived seed(s)`);
rmSync(ctxDir, { recursive: true, force: true });

console.log(`\n══ RESULT: ${pass} passed, ${fail} failed ══`);
process.exit(fail ? 1 : 0);
