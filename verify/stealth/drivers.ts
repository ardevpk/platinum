// The two CDP clients the scorecard measures with.
//
//   playwright  chromium.connectOverCDP, one new page per visit: the realistic agent client. It
//               enables Runtime (and more) on every page, which some detectors can see.
//   raw         a minimal CDP client that enables no domain at all. It creates a target,
//               navigates it, and reads the page from an isolated world (Page.createIsolatedWorld
//               + Runtime.evaluate with that contextId, which needs no Runtime.enable).
//
// Either way a page is read with DOM-only code (checks.ts extractors), and a cdp_url never
// reaches a log or an error message (api.ts scrub).

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { writeFileSync } from 'node:fs';
import type { Capture } from './checks.ts';
import { scrub } from './api.ts';

export type ClientKind = 'playwright' | 'raw';

export interface Visit {
  /** The navigation's own outcome: HTTP status (Playwright only) or the error that stopped it. */
  nav: { status: number | null; error?: string };
  capture(extract?: () => unknown): Promise<Capture>;
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

export interface Driver {
  open(url: string): Promise<Visit>;
  disconnect(): Promise<void>;
}

const msg = (e: unknown) => scrub(String((e as any)?.message ?? e)).split('\n')[0].slice(0, 300);
const BODY_TEXT = () => (document.body ? document.body.innerText : '');

// ---------- Playwright ----------

export async function playwrightDriver(cdpUrl: string): Promise<Driver> {
  let browser: Browser;
  try { browser = await chromium.connectOverCDP(cdpUrl, { timeout: 90_000 }); }
  catch (e) { throw new Error(`connectOverCDP: ${msg(e)}`); }
  const ctx: BrowserContext = browser.contexts()[0] ?? await browser.newContext();
  return {
    async open(url) {
      const page: Page = await ctx.newPage();
      const nav: Visit['nav'] = { status: null };
      try {
        const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        nav.status = resp ? resp.status() : null;
      } catch (e) { nav.error = msg(e); }
      return {
        nav,
        async capture(extract) {
          const text = await page.evaluate(BODY_TEXT).catch((e) => { throw new Error(`read text: ${msg(e)}`); });
          const title = await page.title().catch(() => '');
          const extra = extract ? await page.evaluate(extract).catch(() => undefined) : undefined;
          return { text, title, status: nav.status, finalUrl: page.url(), extra };
        },
        async screenshot(path) { await page.screenshot({ path, timeout: 30_000 }).catch(() => {}); },
        async close() { await page.close().catch(() => {}); },
      };
    },
    // Disconnects only: the browser itself is deleted through the API.
    async disconnect() { await browser.close().catch(() => {}); },
  };
}

// ---------- raw CDP, no domain ever enabled ----------

export async function rawDriver(cdpUrl: string): Promise<Driver> {
  const ws = new WebSocket(cdpUrl);
  await new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error('raw CDP: connect timed out')), 60_000);
    ws.onopen = () => { clearTimeout(t); ok(); };
    ws.onerror = () => { clearTimeout(t); fail(new Error('raw CDP: connect failed')); };
  });
  let seq = 0;
  const pending = new Map<number, (d: any) => void>();
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data));
    if (d.id && pending.has(d.id)) { pending.get(d.id)!(d); pending.delete(d.id); }
  };
  const send = (method: string, params: object = {}, sessionId?: string, timeoutMs = 30_000) => new Promise<any>((ok, fail) => {
    const id = ++seq;
    const t = setTimeout(() => { pending.delete(id); fail(new Error(`raw CDP: ${method} timed out`)); }, timeoutMs);
    pending.set(id, (d) => { clearTimeout(t); d.error ? fail(new Error(`raw CDP: ${method}: ${d.error.message}`)) : ok(d.result); });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  return {
    async open(url) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const nav: Visit['nav'] = { status: null };
      try {
        const r = await send('Page.navigate', { url }, sessionId, 60_000);
        if (r?.errorText) nav.error = r.errorText;
      } catch (e) { nav.error = msg(e); }
      return {
        nav,
        async capture(extract) {
          // A fresh isolated world per read: a navigation (a challenge reload) drops the old one.
          const tree = await send('Page.getFrameTree', {}, sessionId);
          const w = await send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'camo' }, sessionId);
          const expression = `(() => ({ text: (${BODY_TEXT.toString()})(), title: document.title, url: location.href, extra: ${extract ? `(${extract.toString()})()` : 'undefined'} }))()`;
          const ev = await send('Runtime.evaluate', { expression, contextId: w.executionContextId, returnByValue: true }, sessionId);
          if (ev.exceptionDetails) throw new Error(`read page: ${ev.exceptionDetails.text ?? 'exception'}`);
          const v = ev.result?.value ?? {};
          return { text: v.text ?? '', title: v.title, status: null, finalUrl: v.url, extra: v.extra };
        },
        async screenshot(path) {
          try {
            const s = await send('Page.captureScreenshot', { format: 'png' }, sessionId, 30_000);
            if (s?.data) writeFileSync(path, Buffer.from(s.data, 'base64'));
          } catch { /* evidence only */ }
        },
        async close() { await send('Target.closeTarget', { targetId }).catch(() => {}); },
      };
    },
    async disconnect() { try { ws.close(); } catch { /* gone */ } },
  };
}

export const driverFor = (kind: ClientKind, cdpUrl: string) => (kind === 'playwright' ? playwrightDriver(cdpUrl) : rawDriver(cdpUrl));
