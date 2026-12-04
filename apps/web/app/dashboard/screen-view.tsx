'use client';
// A headful browser's display, drawn by noVNC (screen.ts): the live view of the dashboard
// (BrowsersTab.tsx) and of the embeddable page (app/live) for a headful browser. It shows the
// whole window Chromium draws, at the display's own pace (31 ms key to pixel and about 32 frames a
// second on Dev, against the screencast's 110 ms and 13), and sends the person's mouse and keys
// only while `control` is on. The control plane decides what any input may do (a view link's
// never reaches the browser), so this component is never the boundary.
//
// The URL carries a live link's token: it lives in this component's props and noVNC's socket,
// never in the DOM, storage or a log. `onState` reports the stream's state (screen.ts
// nextScreenState); on `failed` the caller falls back to the CDP screencast.

import { useEffect, useRef } from 'react';
import { NOVNC_RFB, RFB_SETTINGS, SCREEN_CONNECT_TIMEOUT_MS, nextScreenState, type ScreenEvent, type ScreenState } from './screen';

type Rfb = EventTarget & {
  viewOnly: boolean; scaleViewport: boolean; resizeSession: boolean; qualityLevel: number; compressionLevel: number;
  focusOnClick: boolean; showDotCursor: boolean; background: string;
  disconnect(): void; focus(): void;
};
type RfbClass = new (target: HTMLElement, url: string, options: object) => Rfb;

let loading: Promise<RfbClass> | null = null;
/** noVNC's RFB, loaded once, as the native ES module it ships as (public/vendor/novnc-1.6.0). */
function loadRfb(): Promise<RfbClass> {
  loading ??= import(/* webpackIgnore: true */ /* turbopackIgnore: true */ NOVNC_RFB as string)
    .then((m: { default: RfbClass }) => m.default)
    .catch((e) => { loading = null; throw e; });
  return loading;
}

export function ScreenView({ url, control, onState, className, style }: {
  url: string;
  /** Send the person's mouse and keys (a control or drive link). Off: view only. */
  control: boolean;
  onState?: (state: ScreenState, why?: string) => void;
  className?: string;
  style?: React.CSSProperties;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<Rfb | null>(null);
  const controlRef = useRef(control);
  controlRef.current = control;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let state: ScreenState = 'off', gone = false, rfb: Rfb | null = null;
    const step = (ev: ScreenEvent, why?: string) => {
      const next = nextScreenState(state, ev);
      if (next === state) return;
      state = next;
      if (!gone) onStateRef.current?.(state, why);
    };
    step('start');
    const timer = setTimeout(() => { if (state === 'connecting') { step('timeout', 'the display did not answer'); rfb?.disconnect(); } }, SCREEN_CONNECT_TIMEOUT_MS);
    loadRfb().then((RFB) => {
      if (gone) return;
      rfb = new RFB(el, url, { shared: RFB_SETTINGS.shared, wsProtocols: [...RFB_SETTINGS.wsProtocols] });
      rfb.viewOnly = !controlRef.current;
      rfb.scaleViewport = RFB_SETTINGS.scaleViewport;
      rfb.resizeSession = RFB_SETTINGS.resizeSession;
      rfb.qualityLevel = RFB_SETTINGS.qualityLevel;
      rfb.compressionLevel = RFB_SETTINGS.compressionLevel;
      rfb.focusOnClick = true;
      rfb.background = 'transparent';
      rfb.addEventListener('connect', () => { clearTimeout(timer); step('connect'); });
      rfb.addEventListener('disconnect', (e) => step('disconnect', (e as CustomEvent).detail?.clean ? 'disconnected' : 'the stream dropped'));
      rfb.addEventListener('securityfailure', (e) => step('securityfailure', String((e as CustomEvent).detail?.reason ?? 'refused')));
      rfbRef.current = rfb;
    }, () => step('securityfailure', 'the display client did not load'));
    return () => {
      gone = true;
      clearTimeout(timer);
      rfbRef.current = null;
      try { rfb?.disconnect(); } catch { /* already gone */ }
      // noVNC leaves its canvas behind on disconnect.
      el.replaceChildren();
    };
  }, [url]);

  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = !control;
    if (control) rfb.focus();
  }, [control]);

  return <div ref={box} className={className} style={style} aria-label="the browser's screen" />;
}
