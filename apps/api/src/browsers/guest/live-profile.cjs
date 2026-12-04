// A live image's profile (browsers/liveImage.ts, image.ts LIVE_SH): the Chromium in the image made
// its profile in the template's builder, so whatever the profile holds at the capture is every
// clone's. Run by the supervisor with one of:
//
//   close <port>   every page of that Chromium closed (the builder, before the capture: the image
//                  holds no tab, and a clone's first tab is made after its restore).
//   audit <dir>    exits 1, naming each, when the profile holds what must never be shared between
//                  clones: a UMA client id (client_id2: the image's Chromium runs without
//                  --metrics-recording-only, so it makes none), browser sign-in on (the managed
//                  policy turns it off, so no Dice header carries the device id to Google), or a
//                  GCM check-in (device credentials). The supervisor then restores every clone of
//                  the image with a fresh Chromium and profile.
//   scrub <dir>    the profile's identifiers removed before a Chromium starts on it after the
//                  restore (a restart): the UMA client id and entropy sources (Local State), the
//                  enterprise profile GUID and the sign-in device id (Preferences), and the GCM
//                  store. Chromium makes new ones at its start, so a restarted Chromium shares none
//                  of the image's. A running Chromium keeps the ones it read at its start (in its
//                  memory) and writes them back: they are not scrubbed under it.
//
// The supervisor runs audit and scrub as the browser user, which owns the profile.

'use strict';
const fs = require('fs'), path = require('path');

/** Each identifier by the file it lives in, as a key path. */
const LOCAL_STATE = [
  ['user_experience_metrics', 'client_id2'], ['user_experience_metrics', 'client_id_timestamp'],
  ['user_experience_metrics', 'limited_entropy_randomization_source'], ['user_experience_metrics', 'low_entropy_source3'],
  ['user_experience_metrics', 'pseudo_low_entropy_source'],
];
const PREFERENCES = [['enterprise_profile_guid'], ['google', 'services', 'signin_scoped_device_id']];
const GCM_STORE = 'GCM Store';
/** The GCM store's only part a fresh profile has: the push key store, empty until a site subscribes. */
const GCM_FRESH = new Set(['Encryption']);

const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const get = (o, keys) => keys.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);

/** Removes each key path from a JSON file, written back in place of it (a temporary file renamed);
 *  a file that is absent or not JSON is left as it is. Whether anything was removed. */
function scrubFile(file, paths) {
  const o = read(file);
  if (!o) return false;
  let n = 0;
  for (const keys of paths) {
    const parent = get(o, keys.slice(0, -1));
    if (parent && typeof parent === 'object' && keys[keys.length - 1] in parent) { delete parent[keys[keys.length - 1]]; n++; }
  }
  if (!n) return false;
  fs.writeFileSync(`${file}.pt-scrub`, JSON.stringify(o));
  fs.renameSync(`${file}.pt-scrub`, file);
  return true;
}

function audit(dir) {
  const problems = [];
  const ls = read(path.join(dir, 'Local State'));
  const prefs = read(path.join(dir, 'Default', 'Preferences'));
  if (!ls || !prefs) problems.push('no profile');
  if (get(ls, LOCAL_STATE[0]) !== undefined) problems.push('a UMA client id (client_id2)');
  if (prefs && get(prefs, ['signin', 'allowed']) !== false) problems.push('browser sign-in on (signin.allowed)');
  let gcm = [];
  try { gcm = fs.readdirSync(path.join(dir, 'Default', GCM_STORE)).filter((f) => !GCM_FRESH.has(f)); } catch { /* none */ }
  if (gcm.length) problems.push(`a GCM check-in (${gcm.slice(0, 4).join(', ')})`);
  return problems;
}

function scrub(dir) {
  const done = [];
  if (scrubFile(path.join(dir, 'Local State'), LOCAL_STATE)) done.push('Local State');
  if (scrubFile(path.join(dir, 'Default', 'Preferences'), PREFERENCES)) done.push('Preferences');
  const g = path.join(dir, 'Default', GCM_STORE);
  if (fs.existsSync(g)) { fs.rmSync(g, { recursive: true, force: true }); done.push(GCM_STORE); }
  return done;
}

async function closePages(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  for (const t of list) if (t.type === 'page') await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`).catch(() => {});
}

module.exports = { audit, scrub, LOCAL_STATE, PREFERENCES };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'audit') {
    const p = audit(arg);
    if (p.length) { console.log(p.join('; ')); process.exit(1); }
  } else if (cmd === 'scrub') {
    const d = scrub(arg);
    if (d.length) console.log(`[pt-browser] the image's profile identifiers removed (${d.join(', ')})`);
  } else if (cmd === 'close') {
    closePages(Number(arg)).catch((e) => { console.log(`[pt-browser] the image's tabs were not closed: ${e.message}`); process.exit(1); });
  } else {
    console.log('usage: live-profile.js audit|scrub <profile dir> | close <port>');
    process.exit(2);
  }
}
