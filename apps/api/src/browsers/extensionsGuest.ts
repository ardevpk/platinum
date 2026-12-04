// The guest half of a browser's extensions (extensions.ts): what a create with `extensions`
// puts into the browser's guest before Chromium is first handed out.
//
//   1. Each extension's files go into EXTENSION_ROOT/<bex id>/, root's (0755 directories, 0644
//      files): Chromium, as the browser user, reads them and cannot change them.
//   2. A managed policy, EXTENSION_POLICY_FILE, allows them and nothing else to be installed
//      (below), named to sort after every other policy file of ours, since Chromium takes a
//      policy set in two files from the one whose name sorts last.
//   3. `--load-extension=<dirs>` is added to the launch flags ($L/flags, image.ts LAUNCH_DIR),
//      keeping what is there (a proxy's switches), and Chromium is restarted on them: the
//      supervisor starts it again within a second. Chromium reads both only at its start.
//
// One exec does 1 to 3, then one restart. A browser without extensions gets none of it: no
// file, no policy, no switch, no restart (its create never calls this).
//
// WHY THE POLICY ALLOWS '*' AND BLOCKS THE STORE. `--load-extension` is not an install, but
// Chromium refuses to load ANY unpacked extension while the policy blocks '*' (in
// ExtensionInstallBlocklist or ExtensionSettings), even one whose ID the policy allows by name
// (measured, Chrome for Testing 159, 2026-12-04: blocked '*' plus the ID allowed loaded nothing;
// blocked '*' with no ID left out, nothing). A headful browser's policy blocks '*' (open #4018:
// no extension a live-view user could install). So with extensions attached, this file (sorting
// after it) allows '*' for the command line, and keeps every way to install one shut instead:
// Chrome Web Store extensions are blocked by their update URL, no site may serve a CRX
// (install_sources []), and only extensions, no apps or themes, are allowed. Measured the same
// day: with a pt-screen.json blocking '*' beside it, the attached extension's content script ran.

import { ulid } from 'ulid';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import { LAUNCH_DIR, RESTART_CHROMIUM_CMD } from './image';
import { EXTENSION_ROOT, extensionDir, type AttachedExtension } from './extensions';

/** Read by Chrome for Testing (the image links /etc/chromium/policies here); sorts after
 *  pt-restricted-cdp.json and pt-screen.json. */
export const EXTENSION_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-x-extensions.json';
const WEB_STORE_UPDATE_URL = 'https://clients2.google.com/service/update2/crx';
const STEP_TIMEOUT_MS = 60_000;

/** The managed policy of a browser with these extensions (see the top). */
export function extensionPolicy(chromeIds: readonly string[]) {
  return {
    ExtensionInstallBlocklist: [] as string[],
    ExtensionInstallAllowlist: [...chromeIds],
    ExtensionInstallSources: [] as string[],
    ExtensionAllowedTypes: ['extension'],
    ExtensionSettings: <Record<string, Record<string, unknown>>>{
      '*': { installation_mode: 'allowed', install_sources: [] as string[], allowed_types: ['extension'] },
      [`update_url:${WEB_STORE_UPDATE_URL}`]: { installation_mode: 'blocked' },
      ...Object.fromEntries(chromeIds.map((id) => [id, { installation_mode: 'allowed' }])),
    },
  };
}

/** The launch switch that loads these extensions. One plain word: the supervisor splits the
 *  flags file on whitespace, and no extension directory holds a space or a comma. */
export const loadExtensionFlag = (ids: readonly string[]) => `--load-extension=${ids.map(extensionDir).join(',')}`;

/**
 * The in-guest step, run as root by node: argv is the root, the policy file, the policy JSON, the
 * flags file, the flags to start from when there is none yet, the switch, then `<bex id>=<bundle>`
 * pairs. Unpacks each PTX1 bundle (extensions.ts packFiles) into root/<id>/ afresh, checking every
 * name again (no absolute path, no `..`); writes the policy through a temporary file; replaces any
 * --load-extension= in the flags with the switch; deletes the bundles. Prints one JSON line.
 */
export const INSTALL_JS = `const fs=require('fs'),path=require('path'),z=require('zlib');
const [root,pfile,policy,ffile,base,flag,...pairs]=process.argv.slice(1);
try{
if(fs.existsSync(root)&&fs.lstatSync(root).isSymbolicLink())fs.unlinkSync(root);
fs.mkdirSync(root,{recursive:true,mode:0o755});fs.chmodSync(root,0o755);
let files=0;
for(const pair of pairs){const i=pair.indexOf('='),id=pair.slice(0,i),bundle=pair.slice(i+1);
if(!/^bex_[0-9A-Z]{26}$/.test(id))throw new Error('bad extension id');
const dest=path.join(root,id);fs.rmSync(dest,{recursive:true,force:true});fs.mkdirSync(dest,{mode:0o755});
const b=z.gunzipSync(fs.readFileSync(bundle));if(b.toString('latin1',0,4)!=='PTX1')throw new Error('not a PTX1 bundle');
let o=4;while(o<b.length){const n=b.readUInt16LE(o);o+=2;const name=b.toString('utf8',o,o+n);o+=n;const s=b.readUInt32LE(o);o+=4;
if(!name||name.startsWith('/')||name.includes('\\\\')||name.split('/').some((p)=>p===''||p==='.'||p==='..'))throw new Error('bad file name');
const f=path.join(dest,name);if(!f.startsWith(dest+'/'))throw new Error('bad file name');
fs.mkdirSync(path.dirname(f),{recursive:true,mode:0o755});fs.writeFileSync(f,b.subarray(o,o+s),{mode:0o644});o+=s;files++}
fs.rmSync(bundle,{force:true})}
fs.mkdirSync(path.dirname(pfile),{recursive:true});fs.writeFileSync(pfile+'.new',policy,{mode:0o644});fs.renameSync(pfile+'.new',pfile);
const cur=fs.existsSync(ffile)?fs.readFileSync(ffile,'utf8'):base;
const words=cur.split(/\\s+/).filter((w)=>w&&!w.startsWith('--load-extension='));words.push(flag);
fs.writeFileSync(ffile+'.new',words.join(' ')+'\\n',{mode:0o644});fs.renameSync(ffile+'.new',ffile);
console.log(JSON.stringify({ok:true,files}))}catch(e){console.log(JSON.stringify({ok:false,error:String(e&&e.message||e).slice(0,300)}))}`;

/** The argv of the in-guest step. */
export function installCmd(exts: ReadonlyArray<{ id: string; chrome_id: string }>, bundles: readonly string[], baseFlags: readonly string[]): string[] {
  return ['node', '-e', INSTALL_JS, EXTENSION_ROOT, EXTENSION_POLICY_FILE, JSON.stringify(extensionPolicy(exts.map((e) => e.chrome_id))),
    `${LAUNCH_DIR}/flags`, baseFlags.join(' '), loadExtensionFlag(exts.map((e) => e.id)), ...exts.map((e, i) => `${e.id}=${bundles[i]}`)];
}

/**
 * Put `exts` into a running browser's guest and restart Chromium on them. `baseFlags`: the launch
 * flags Chromium was started with from the create's env, for when no flags file exists yet (a
 * quick managed proxy's switches, image.ts LAUNCH_FLAGS_ENV). Throws with the guest's reason.
 */
export async function installExtensions(sandboxId: string, exts: readonly AttachedExtension[], baseFlags: readonly string[] = []): Promise<void> {
  const bundles = exts.map((e) => `/tmp/pt-ext-${e.id}-${ulid()}.ptx`);
  try {
    // The bundle is gzipped already: written as it is stored.
    for (const [i, e] of exts.entries()) await writeFile(sandboxId, bundles[i]!, e.bundle, 0o600, STEP_TIMEOUT_MS);
    const r = await execInvm(sandboxId, installCmd(exts, bundles, baseFlags), STEP_TIMEOUT_MS);
    const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
    let answer: { ok?: boolean; error?: string } = {};
    try { answer = JSON.parse(line); } catch { /* not the script's */ }
    if (answer.ok !== true) throw new Error(answer.error ?? `the install step exited ${r.exit_code ?? 'without a status'}`);
  } catch (e) {
    for (const b of bundles) await deletePath(sandboxId, b).catch(() => {});
    throw e;
  }
  await execInvm(sandboxId, RESTART_CHROMIUM_CMD, 15_000);
}
