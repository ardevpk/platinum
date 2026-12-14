// Start the web app first, then: ADMIN_WEB_ORIGIN=http://localhost:3199 node scripts/browser/admin-shell-smoke.mjs
// Uses the repository's existing API browser dependency. All admin/auth responses are intercepted.
import assert from 'node:assert/strict';
import { chromium } from '../../../api/node_modules/playwright/index.mjs';
import { adminFixture } from './admin-fixtures.mjs';
const origin = process.env.ADMIN_WEB_ORIGIN || 'http://localhost:3199';
const browser = await chromium.launch({ headless: true });
const results = {};
const errors = [];
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
let authStatus = 200;
let authDelay = 0;
let fleetDelay = 0;
const writes = [];
await context.route('**/*', async route => {
  const req = route.request();
  const path = new URL(req.url()).pathname;
  if (!path.startsWith('/internal/admin/') && !path.startsWith('/api/auth/')) return route.continue();
  if (req.method() !== 'GET') writes.push({ path, method: req.method(), body: req.postDataJSON() });
  const auth = path.endsWith('regions.json');
  const delay = auth ? authDelay : path.endsWith('overview.json') ? fleetDelay : 0;
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  await route.fulfill({ status: auth ? authStatus : 200, contentType: 'application/json',
    body: JSON.stringify(auth && authStatus !== 200 ? { error: 'Unauthorized' } : adminFixture(path)) });
});
const page = await context.newPage();
page.setDefaultTimeout(10000);
page.setDefaultNavigationTimeout(60000);
page.on('pageerror', e => errors.push(e.message));
const navNames = () => page.locator('nav button').allTextContents().then(a => a.map(s => s.trim().toLowerCase()));
const expectFocus = async locator => {
  await locator.focus();
  assert.equal(await locator.evaluate(el => el.matches(':focus-visible')), true);
  const shadow = await locator.evaluate(el => getComputedStyle(el).boxShadow);
  assert.notEqual(shadow, 'none');
  assert.match(shadow, /(?:rgb\(167, 139, 250\)|rgb\(109, 79, 214\))/);
};
const geometry = () => page.evaluate(() => {
  const rail = document.querySelector('aside');
  const button = rail.querySelector('nav button');
  return { railWidth: rail.getBoundingClientRect().width, navFontPx: parseFloat(getComputedStyle(button).fontSize),
    pageOverflow: Math.max(0, document.documentElement.scrollWidth - innerWidth) };
});
try {
  await page.goto(origin + '/admin');
  await page.getByRole('button', { name: /^overview$/i }).waitFor();
  const originalNav = await navNames();
  results.before = await geometry();
  assert.equal(await page.locator('html.pt-admin-ui').count(), 0, 'default route keeps the existing shell');

  authDelay = 700;
  await page.goto(origin + '/admin?ui=dashboard');
  await page.getByRole('status', { name: 'Loading admin' }).waitFor();
  assert.equal(await page.locator('.admin-loading-rail').evaluate(el => el.getBoundingClientRect().width), 240);
  await page.getByRole('heading', { name: /^overview$/i }).waitFor();
  authDelay = 0;
  await page.getByText('demo-host-01', { exact: true }).waitFor();
  assert.deepEqual(await navNames(), originalNav, 'all existing sections stay reachable');
  results.after = await geometry();
  assert.equal(results.after.railWidth, 240);
  assert.equal(results.after.navFontPx, 13);
  assert.equal(results.after.pageOverflow, 0);

  for (const theme of ['light', 'dark']) {
    await page.getByRole('button', { name: 'Theme: ' + theme, exact: true }).click();
    await page.waitForFunction(t => localStorage.getItem('pt-theme') === t, theme);
    assert.equal(await page.getByRole('button', { name: 'Theme: ' + theme }).getAttribute('aria-pressed'), 'true');
    results[theme] = await page.locator('.admin-main').evaluate(el => getComputedStyle(el).backgroundColor);
  }
  assert.notEqual(results.light, results.dark);

  fleetDelay = 700;
  await page.getByRole('button', { name: /^fleet$/i }).click();
  await page.getByRole('heading', { name: /^fleet.*hosts$/i }).waitFor();
  assert.ok(await page.locator('.admin-content .skeleton').count(), 'delayed inventory displays placeholders');
  await page.getByRole('button', { name: /add host/i }).waitFor();
  assert.equal(new URL(page.url()).hash, '#fleet/hosts');
  fleetDelay = 0;
  const controls = await page.locator('.admin-content button').allTextContents();
  assert.ok(controls.some(s => /add host/i.test(s)), 'existing host action stays visible');
  await page.reload();
  await page.getByRole('heading', { name: /^fleet.*hosts$/i }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Theme: dark' }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: /^compute units$/i }).click();
  await page.getByPlaceholder('search id · template · ip · org…').waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: /^fleet.*hosts$/i }).waitFor();

  // Measure click-to-painted-heading on warmed navigation; no API timing is inferred.
  results.navigationMs = [];
  for (let i = 0; i < 10; i++) {
    results.navigationMs.push(await page.evaluate(async i => {
      const name = i % 2 ? 'Fleet' : 'Overview';
      const button = [...document.querySelectorAll('nav button')].find(b => b.textContent.trim() === name.toLowerCase());
      const start = performance.now();
      button.click();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!document.querySelector('h1').textContent.toLowerCase().startsWith(name.toLowerCase())) throw new Error('Wrong heading');
      return performance.now() - start;
    }, i));
  }
  assert.ok(Math.max(...results.navigationMs) < 400, 'warmed navigation paints within 400ms');

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('.admin-sidebar').isVisible(), false, 'closed drawer is removed from keyboard access');
  await page.keyboard.press('Tab');
  await expectFocus(page.getByRole('button', { name: 'Theme: light' }));
  await expectFocus(page.getByRole('button', { name: 'Open navigation' }));
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.admin-sidebar').isVisible(), true);
  await expectFocus(page.getByRole('button', { name: 'Close navigation' }));
  assert.equal(await page.getByRole('button', { name: 'Close navigation' }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator('.admin-sidebar button').last().evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await page.getByRole('button', { name: 'Close navigation' }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button', { name: 'Open navigation' }).evaluate(el => el === document.activeElement), true);
  assert.equal(await page.locator('.admin-sidebar').isVisible(), false);
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.locator('nav').getByRole('button', { name: /^fleet$/i }).click();
  await page.getByRole('heading', { name: /^fleet.*hosts$/i }).waitFor();
  await page.locator('.admin-mobile-tabs').getByRole('button', { name: 'cache nodes', exact: true }).click();
  await page.getByRole('heading', { name: /^fleet.*cache nodes$/i }).waitFor();
  results.mobile = await geometry();
  assert.equal(results.mobile.pageOverflow, 0);
  assert.equal(writes.length, 0, 'navigation and themes issue no mutations');

  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.setViewportSize({ width: 900, height: 900 });
  await page.waitForFunction(() => document.querySelector('.admin-sidebar').dataset.open === 'false');
  await page.getByRole('button', { name: 'Theme: light' }).focus();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('.admin-sidebar').isVisible(), false, 'resizing cannot reopen a drawer over background focus');

  authStatus = 403;
  await page.goto(origin + '/admin?ui=dashboard');
  await page.getByText('Operator panel — staff only.').waitFor();
  assert.equal(await page.locator('html.pt-admin-ui').count(), 0, 'denied users retain the existing login');
  assert.equal(await page.locator('.admin-shell').count(), 0);
  await page.getByRole('button', { name: 'continue with Google' }).click();
  await page.getByText('oauth init failed', { exact: true }).waitFor();
  assert.equal(writes.at(-1).body.callbackURL, new URL(page.url()).origin + '/_admin/?ui=dashboard');
  await page.goto(origin + '/admin');
  await page.getByRole('button', { name: 'continue with Google' }).click();
  await page.getByText('oauth init failed', { exact: true }).waitFor();
  assert.equal(writes.at(-1).body.callbackURL, new URL(page.url()).origin + '/_admin/');
  assert.deepEqual(errors, [], 'no uncaught browser errors');
  console.log(JSON.stringify({ result: 'PASS', ...results }, null, 2));
} finally {
  await browser.close();
}
