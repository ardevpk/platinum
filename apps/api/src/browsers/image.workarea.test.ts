// A headful browser's work area: the fingerprint keeps its platform's (a GNOME top bar, a Windows
// taskbar, a macOS menu bar) and the supervisor has the window manager keep it free, so the page
// reads screen.availHeight below screen.height and a maximized window shorter than the screen, as
// on any desktop. Measured on Dev (2026-12-03): with the margins, _NET_WORKAREA 0,32,1920,1048 and
// a 1920x1048 window; creepjs "like headless" 50% to 38% (noTaskbar and hasVvpScreenRes gone).

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintEnv, fingerprintFor, type Platform } from './fingerprint';
import { HEADFUL_SCREEN, HEADFUL_SUPERVISOR, headfulFingerprint } from './image';

const dir = mkdtempSync(join(tmpdir(), 'pt-workarea-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('a headful fingerprint keeps its platform\'s work area, and its window fills the rest of the display', () => {
  for (const [platform, top, bottom] of [['linux', 32, 0], ['windows', 0, 48], ['mac', 25, 0]] as [Platform, number, number][]) {
    const fp = headfulFingerprint(fingerprintFor('wa', { platform }));
    expect(fp.screen).toEqual({ width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height });
    expect(fp.workArea).toEqual({ top, bottom });
    expect(fp.window).toEqual({ width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height - top - bottom });
    expect(fingerprintEnv(fp).PT_BROWSER_SCREEN).toBe(`{0,0 1920x1080 workAreaTop=${top} workAreaBottom=${bottom}}`);
  }
});

test('the window manager\'s config is the image\'s with the env\'s work area as margins, read again before each Chromium', () => {
  const lines = HEADFUL_SUPERVISOR.split('\n');
  // wm(), the writer, as the supervisor defines it, run on files under a temp dir.
  const at = lines.findIndex((l) => l.startsWith('wm() { '));
  expect(at).toBeGreaterThan(0);
  const rc = join(dir, 'rc.xml'), out = join(dir, 'openbox.xml');
  writeFileSync(rc, '<?xml version="1.0"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc">\n  <dock><noStrut>yes</noStrut></dock>\n</openbox_config>\n');
  const writer = `${lines.slice(at, at + 2).join('\n').replace('/etc/xdg/openbox/rc.xml', rc).replace('/run/pt-browser/openbox.xml', out)}\nwm`;
  const run = (screen?: string) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
    if (screen) env.PT_BROWSER_SCREEN = screen;
    expect(Bun.spawnSync(['sh', '-c', writer], { env }).exitCode).toBe(0);
    return readFileSync(out, 'utf8');
  };
  const margins = (t: number, b: number) => `<margins><top>${t}</top><bottom>${b}</bottom></margins></openbox_config>`;
  expect(run(fingerprintEnv(headfulFingerprint(fingerprintFor('wa', { platform: 'linux' }))).PT_BROWSER_SCREEN)).toContain(margins(32, 0));
  expect(run(fingerprintEnv(headfulFingerprint(fingerprintFor('wa', { platform: 'windows' }))).PT_BROWSER_SCREEN)).toContain(margins(0, 48));
  // A browser without a fingerprint: no margins, as before.
  const none = run();
  expect(none).toContain(margins(0, 0));
  expect(none).toStartWith('<?xml version="1.0"?>\n<openbox_config');
  expect(none).toContain('<dock><noStrut>yes</noStrut></dock>');

  // The display start writes it before openbox, which reads that file; each Chromium start writes
  // it again (a restored guest's env comes after its display), has openbox read it, and waits
  // (bounded) for the work area to be in force.
  const sup = HEADFUL_SUPERVISOR;
  const first = sup.indexOf('\nwm\n');
  const wm = sup.indexOf('openbox --sm-disable --config-file /run/pt-browser/openbox.xml');
  expect(first).toBeGreaterThan(sup.indexOf('wm() { '));
  expect(wm).toBeGreaterThan(first);
  const loop = sup.indexOf('  wm; DISPLAY=:1 ');
  const reconfigure = sup.indexOf('openbox --reconfigure');
  const wait = sup.indexOf('xprop -root _NET_WORKAREA 2>/dev/null | grep -q "= 0, ${wt:-0}, " || [ $n -ge 20 ]');
  const chromium = sup.indexOf('/usr/bin/chromium $(cat $R/chromium.flags)');
  expect(loop).toBeGreaterThan(wm);
  expect(reconfigure).toBeGreaterThan(loop);
  expect(wait).toBeGreaterThan(reconfigure);
  expect(chromium).toBeGreaterThan(wait);
  expect(Bun.spawnSync(['sh', '-n', '-c', sup]).exitCode).toBe(0);
});
