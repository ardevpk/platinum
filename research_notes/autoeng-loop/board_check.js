const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const els = {};
const mk = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} },
  setAttribute() {}, appendChild() {}, querySelector: () => mk(id + '>q'), querySelectorAll: () => [], addEventListener() {} });
global.document = { getElementById: mk, querySelector: (s) => mk(s), querySelectorAll: () => [], createElement: (t) => mk('new-' + t), addEventListener() {}, body: mk('body') };
global.window = global; global.location = { search: '?t=x' };
global.localStorage = { getItem: () => null, setItem() {} };
global.fetch = async () => ({ json: async () => data, ok: true });
global.setInterval = () => 0; global.setTimeout = () => 0;
let src = fs.readFileSync(process.argv[3], 'utf8');
src += '\n;globalThis.__tick = (typeof tick === "function") ? tick : null;';
try { eval(src); } catch (e) { console.log('EVAL ERROR', e && e.stack); process.exit(1); }
(async () => {
  try { await globalThis.__tick(); } catch (e) { console.log('TICK ERROR', e && e.stack); process.exit(1); }
  const out = id => (els[id] || {}).innerHTML || '';
  for (const id of ['giga', 'wins', 'pw', 'lb', 'suite', 'exps', 'props', 'twin']) console.log(id.padEnd(6), String(out(id).length).padStart(6), 'chars', out(id).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 150));
})();
