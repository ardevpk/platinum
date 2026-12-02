// What a live link may send over CDP, and what an agent may send while a person has control.
//
// A live link (browsers/live.ts) is a CDP connection the control plane relays and filters
// (browsers/liveRelay.ts). Its scope is one of two allowlists, built from the restricted
// browser's filter (guest/cdp-filter.cjs): the same parser, the same session rule (a session on
// a page that is not a web page takes no command), the same answer for a refused method.
//
//   view     watch: list and follow the tabs, attach to a page, screencast it, take a still.
//            No Input, no Runtime (but one fixed read, below), no Network, no navigation.
//   control  view plus a person's hands: mouse, keys, text, touch, bring a tab to the front,
//            back and forward, reload, answer a dialog. Still no Runtime, Network, Storage,
//            DOM or cookie read, so a control link cannot export the browser's session.
//
// The one Runtime call either scope may make is the live view's own probe of a tab's age
// (apps/web live-session.ts): `performance.timeOrigin`, by value, in exactly that form.
//
// While a handoff is active (live.ts), the browser's other CDP connections (the agent's) lose
// what would race the person: with block "input" every Input method, navigation, tab moves
// and dialogs; with block "all" everything but what keeps the browser responsive.

import type { Socket } from 'node:net';

type Sessions = Map<string, { type?: string; url?: string }>;
export type Policy = { methods: Set<string>; checks: Map<string, (p: any) => boolean>; refused: string };
type Filter = {
  command(text: string, sessions: Sessions, policy?: Policy): { forward?: string; reply?: string };
  event(text: string, sessions: Sessions): string | null;
  relay(client: Socket, upstream: Socket, head: Buffer, log?: (...a: unknown[]) => void): void;
  CHECKS: Map<string, (p: any) => boolean>;
  RESTRICTED: Policy;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const filter = require('./guest/cdp-filter.cjs') as Filter;

export type LiveMode = 'view' | 'control';
export const LIVE_MODES: readonly LiveMode[] = ['view', 'control'];

const names = (s: string) => s.trim().split(/\s+/);

/** Exactly the live view's probe: `{ expression: 'performance.timeOrigin', returnByValue: true }`. */
const PROBE = (p: any) => {
  const keys = Object.keys(p).sort();
  return keys.length === 2 && keys[0] === 'expression' && keys[1] === 'returnByValue'
    && p.expression === 'performance.timeOrigin' && p.returnByValue === true;
};

export const VIEW_METHODS = names(`
  Browser.getVersion
  Target.setDiscoverTargets Target.getTargets Target.getTargetInfo Target.attachToTarget Target.detachFromTarget
  Page.startScreencast Page.stopScreencast Page.screencastFrameAck Page.captureScreenshot Page.getLayoutMetrics
  Runtime.evaluate`);

export const CONTROL_METHODS = [...VIEW_METHODS, ...names(`
  Input.dispatchMouseEvent Input.dispatchKeyEvent Input.insertText Input.imeSetComposition Input.dispatchTouchEvent
  Input.dispatchDragEvent
  Page.bringToFront Page.reload Page.getNavigationHistory Page.navigateToHistoryEntry Page.handleJavaScriptDialog`)];

const checks = (extra: [string, (p: any) => boolean][]) => new Map<string, (p: any) => boolean>([
  // Flat sessions only, and drag data without files: the restricted filter's own checks.
  ['Target.attachToTarget', filter.CHECKS.get('Target.attachToTarget')!],
  ['Input.dispatchDragEvent', filter.CHECKS.get('Input.dispatchDragEvent')!],
  ['Runtime.evaluate', PROBE],
  ...extra,
]);

export const POLICIES: Record<LiveMode, Policy> = {
  view: { methods: new Set(VIEW_METHODS), checks: checks([]), refused: 'this live link is view only' },
  control: {
    methods: new Set(CONTROL_METHODS),
    // A reload may carry a script to run in the page: a control link sends none.
    checks: checks([['Page.reload', (p) => p.scriptToEvaluateOnLoad === undefined]]),
    refused: 'a control live link sends input and watches, nothing else',
  },
};

// ── handoff: the agent's connections while a person has control ─────────────

export type HandoffBlock = 'input' | 'all';
export const HANDOFF_BLOCKS: readonly HandoffBlock[] = ['input', 'all'];

/** block "input": what acts as the user or moves the page under the person's hands. */
const RACES_THE_PERSON = new Set(names(`
  Page.navigate Page.reload Page.navigateToHistoryEntry Page.stopLoading Page.close Page.bringToFront
  Page.handleJavaScriptDialog Target.createTarget Target.closeTarget Target.activateTarget DOM.setFileInputFiles`));
/** block "all": what keeps the browser responsive. A target opened during the handoff waits for
 *  every client that holds it (Runtime.runIfWaitingForDebugger), and an agent that intercepts
 *  requests must keep answering them, or the person's page stops loading. */
const KEEPS_ALIVE = new Set(names(`
  Browser.getVersion Runtime.runIfWaitingForDebugger
  Target.setAutoAttach Target.setDiscoverTargets Target.getTargets Target.getTargetInfo
  Target.attachToTarget Target.attachToBrowserTarget Target.detachFromTarget
  Page.screencastFrameAck Fetch.continueRequest Fetch.continueResponse Fetch.continueWithAuth`));

export function handoffRefuses(block: HandoffBlock, method: string): boolean {
  if (block === 'all') return !KEEPS_ALIVE.has(method);
  return method.startsWith('Input.') || RACES_THE_PERSON.has(method);
}

export type Gate = { id: string; block: HandoffBlock };

/**
 * One agent message while a handoff is active: forward it (re-serialized, so Chromium reads what
 * was judged), or the CDP error the agent gets instead. A message that is not a CDP command
 * goes on unread: Chromium answers it as it would.
 */
export function gateCommand(text: string, gate: Gate): { forward: string } | { reply: string } {
  let m: any;
  try { m = JSON.parse(text); } catch { return { forward: text }; }
  if (!m || typeof m !== 'object' || typeof m.method !== 'string') return { forward: text };
  if (!handoffRefuses(gate.block, m.method)) return { forward: JSON.stringify(m) };
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  return {
    reply: JSON.stringify({
      id, error: { code: -32000, message: `${m.method} is refused: a person has control of this browser (handoff ${gate.id}); retry once it ends` },
      ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
    }),
  };
}
