// Before each Chromium start of a headful browser (image.ts supervisor), as the browser user: the
// profile's page zoom levels are removed, so a zoom set during a session (a drive link's person can
// still reach the app menu's Zoom) never outlives its Chromium. A page's zoom moves its
// devicePixelRatio, which a fingerprint reads, and Chromium keeps it per site in the profile.
// argv[2]: the profile's Preferences file. A missing or unreadable file is left as it is.
'use strict';
const fs = require('fs');
const file = process.argv[2];
let prefs;
try { prefs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { process.exit(0); }
const part = prefs && prefs.partition;
if (!part || typeof part !== 'object') process.exit(0);
let changed = false;
for (const k of ['per_host_zoom_levels', 'default_zoom_level']) if (k in part) { delete part[k]; changed = true; }
if (changed) fs.writeFileSync(file, JSON.stringify(prefs));
