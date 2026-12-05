// Run by contract.test.ts under Node: Playwright's CDP client does not connect under Bun. Connects
// to the CDP URL an SDK returned, opens the page, and prints what it saw as one JSON line.
//   node pwBrowse.fixture.mjs <cdpUrl> <pageUrl>
import { chromium } from 'playwright-core';

const [cdpUrl, pageUrl] = process.argv.slice(2);
const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 15000 });
try {
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto(pageUrl);
  const out = { title: await page.title(), text: (await page.textContent('p')) ?? '', cookies: (await ctx.cookies()).map((c) => `${c.name}=${c.value}`) };
  process.stdout.write(JSON.stringify(out) + '\n');
} finally {
  await browser.close().catch(() => {});
}
