// Reflect the TS SDK surface against packages/sdk-parity.json.
// Prints one 'MISSING ts <root>.<path>' line per gap; exits non-zero if any.
// Run with: bun verify/_parity_ts.ts
import { Platinum, Sandbox, Template } from '../packages/sdk-ts/src/index';
import manifest from '../packages/sdk-parity.json';

const client = new Platinum({ token: 'x', apiUrl: 'http://127.0.0.1:1' });
const sandbox = new Sandbox(client, 'sbx_x');
const template = Template.fromImage('scratch');
const roots: Record<string, any> = { client, sandbox, template };

const missing: string[] = [];
let total = 0;
for (const [root, entries] of Object.entries(manifest as Record<string, any>)) {
  if (root.startsWith('_')) continue;
  for (const e of entries as any[]) {
    total++;
    const parts = e.ts.split('.');
    let cur: any = roots[root];
    // Template factories are static (on the class, not the instance); chain ops
    // are on the instance. Resolve the first segment against instance OR class.
    if (root === 'template' && parts.length === 1) {
      const onInst = cur?.[parts[0]];
      const onClass = (Template as any)[parts[0]];
      if (typeof onInst === 'undefined' && typeof onClass === 'undefined') missing.push(`MISSING ts ${root}.${e.ts}`);
      continue;
    }
    let ok = true;
    for (const part of parts) {
      if (cur == null || typeof cur[part] === 'undefined') { ok = false; break; }
      cur = cur[part];
    }
    if (!ok) missing.push(`MISSING ts ${root}.${e.ts}`);
  }
}

for (const m of missing) console.log(m);
console.log(`ts: ${total - missing.length} present, ${missing.length} missing`);
process.exit(missing.length ? 1 : 0);
