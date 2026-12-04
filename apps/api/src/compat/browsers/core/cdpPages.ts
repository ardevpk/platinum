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
