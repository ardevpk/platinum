// Emit CJS-flavored declaration twins (.d.cts) so TypeScript consumers using
// require() under module:node16/nodenext typecheck (TS1479 otherwise: with
// "type":"module", a lone index.d.ts is ESM-flavored and cannot be required).
// The twins are byte-identical apart from relative specifiers: .js → .cjs, so
// each .d.cts resolves its siblings' .d.cts instead of the ESM .d.ts.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';

for (const f of ['index', 'template', 'errors']) {
  const src = readFileSync(`dist/${f}.d.ts`, 'utf8');
  writeFileSync(`dist/${f}.d.cts`, src.replace(/\.js(?=['"])/g, '.cjs'));
}
copyFileSync('dist/generated/schema.d.ts', 'dist/generated/schema.d.cts');
console.log('build-cts: wrote dist/{index,template,errors}.d.cts + generated/schema.d.cts');
