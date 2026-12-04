// A browser's open pages, read the way any CDP client reads them: one connection to its CDP URL,
// one Target.getTargets, closed. The guest's CDP proxy serves only WebSocket upgrades (no
// /json/list), so this is the one way to list pages from outside the guest. Bounded: a browser
// that does not answer in PAGES_TIMEOUT_MS is reported as such, never waited on.

import { BrowserCompatError } from './errors';
import type { CdpPage } from './types';

export const PAGES_TIMEOUT_MS = 5000;

export async function cdpPages(cdpUrl: string, timeoutMs = PAGES_TIMEOUT_MS): Promise<CdpPage[]> {
  return await new Promise<CdpPage[]>((resolve, reject) => {
    let ws: WebSocket;
    try { ws = new WebSocket(cdpUrl); }
    catch (e) { reject(unreadable((e as Error).message)); return; }
    let done = false;
    const finish = (err: BrowserCompatError | null, pages?: CdpPage[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      if (err) reject(err); else resolve(pages!);
    };
    const timer = setTimeout(() => finish(unreadable(`no answer in ${timeoutMs} ms`)), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
    ws.onmessage = (ev) => {
      let msg: any;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')); }
      catch { return; }
      if (msg?.id !== 1) return;
      if (msg.error) { finish(unreadable(String(msg.error.message ?? 'Target.getTargets failed'))); return; }
      const infos: any[] = Array.isArray(msg.result?.targetInfos) ? msg.result.targetInfos : [];
      finish(null, infos.filter((t) => t?.type === 'page')
        .map((t) => ({ id: String(t.targetId), url: String(t.url ?? ''), title: String(t.title ?? '') })));
    };
    ws.onerror = () => finish(unreadable('the CDP connection failed'));
    ws.onclose = () => finish(unreadable('the CDP connection closed before an answer'));
  });
}

const unreadable = (why: string) =>
  new BrowserCompatError(503, `the browser's pages could not be read: ${why}`, { code: 'browser_not_ready', retryAfterS: 2 });

/**
 * Opens `url` in the browser's first page (a new page when it has none), the way a vendor's
 * "start URL" does: Target.getTargets, attach to the page, Page.navigate, closed once the
 * navigation is under way (not loaded). Best effort, as each vendor documents it: resolves true
 * once Chromium took the navigation, false on any failure or after `timeoutMs`.
 */
export async function cdpOpen(cdpUrl: string, url: string, timeoutMs = PAGES_TIMEOUT_MS): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let ws: WebSocket;
    try { ws = new WebSocket(cdpUrl); }
    catch { resolve(false); return; }
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const send = (id: number, method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    ws.onopen = () => send(1, 'Target.getTargets');
    ws.onmessage = (ev) => {
      let msg: any;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')); }
      catch { return; }
      if (msg?.error && msg.id) { finish(false); return; }
      if (msg?.id === 1) {
        const page = (Array.isArray(msg.result?.targetInfos) ? msg.result.targetInfos : []).find((t: any) => t?.type === 'page');
        if (page) send(2, 'Target.attachToTarget', { targetId: page.targetId, flatten: true });
        else send(4, 'Target.createTarget', { url });
      } else if (msg?.id === 2) {
        const sessionId = msg.result?.sessionId;
        if (typeof sessionId !== 'string') { finish(false); return; }
        send(3, 'Page.navigate', { url }, sessionId);
      } else if (msg?.id === 3) {
        finish(!msg.result?.errorText);
      } else if (msg?.id === 4) {
        finish(typeof msg.result?.targetId === 'string');
      }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}
