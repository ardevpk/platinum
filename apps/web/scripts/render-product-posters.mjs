// Regenerate the product walkthrough stills with the live camera, lights and model.
// Run in apps/web with Playwright and Chromium available (as for build-brand-3d.mjs).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const web = fileURLToPath(new URL('../', import.meta.url));
const output = join(web, 'public/product-art');
const temp = mkdtempSync(join(tmpdir(), 'pt-product-art-'));
let browser;
try {
  const entry = join(temp, 'poster.js');
  writeFileSync(entry, `
    import { createStage } from ${JSON.stringify(resolve(web, 'app/_products/stage3d/scenes.ts'))};
    import { PRODUCT_PAGES } from ${JSON.stringify(resolve(web, 'app/_products/products.ts'))};
    const canvas = document.querySelector('canvas');
    const slug = location.hash.slice(1);
    const stage = createStage(canvas, slug);
    stage.resize(906, 636, 1.5);
    window.framesToDraw = PRODUCT_PAGES[slug].steps.length;
    window.drawPose = (index) => {
      stage.rig.pose(index, 0, true);
      stage.render();
      return canvas.toDataURL('image/webp', .94).split(',')[1];
    };
  `);
  execFileSync('bun', ['build', entry, '--format=iife', '--production', '--outfile', join(temp, 'bundle.js')]);
  const html = join(temp, 'index.html');
  writeFileSync(html, '<canvas></canvas><script src="bundle.js"></script>');
  mkdirSync(output, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  for (const slug of ['sandboxes', 'volumes', 'runners', 'inference', 'browsers']) {
    const page = await browser.newPage();
    page.on('pageerror', console.error);
    await page.goto(pathToFileURL(html).href + '#' + slug);
    const count = await page.evaluate(() => window.framesToDraw);
    if (!count) throw new Error('Could not render ' + slug);
    for (let i = 0; i < count; i++) {
      const data = await page.evaluate(step => window.drawPose(step), i);
      writeFileSync(join(output, slug + '-' + i + '.webp'), Buffer.from(data, 'base64'));
    }
    await page.close();
  }
} finally {
  await browser?.close();
  rmSync(temp, { recursive: true, force: true });
}
