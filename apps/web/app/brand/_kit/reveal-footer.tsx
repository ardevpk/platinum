'use client';

// The reveal footer: PLATINUM, full width, over the violet grain field. It is
// sticky at the bottom underneath the page, so the content scrolls up and off
// it — the page slides over the logo. Pages that use it give their main
// content `position: relative; z-index: 1` and an opaque background (the
// `.reveal-page` class does both); the footer itself sits at z-index 0.
// Pages with their own readable footer pass `base={false}`, so the reveal
// shows nothing but the wordmark over the grain.

import Plate from './plate';
import { PtMark } from './mark';
import { SYNC_CAP, SYNC_PATH, SYNC_WIDTH } from './syncopate-wordmark.mjs';

export default function RevealFooter({ children, accent = '#8b7bff', line = 'Isolation, by design.', base = true }: { children?: React.ReactNode; accent?: string; line?: string; base?: boolean }) {
  return (
    <footer className="reveal-footer">
      {/* the grain, toned down: half strength, fading out toward the top so the
          footer starts as ink and only the lower band glows */}
      <div className="plate reveal-grain"><Plate gen="grain" seed={21} accent={accent} animate={false} /></div>
      <div className="reveal-in">
        {children}
        <svg viewBox={`0 0 ${SYNC_WIDTH} ${SYNC_CAP}`} role="img" aria-label="Platinum" className="reveal-word">
          <path d={SYNC_PATH} fill="currentColor" />
        </svg>
        {base && <div className="reveal-base">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}><PtMark size={16} />{line}</span>
          <span>© 2026 Kortix · Platinum</span>
        </div>}
      </div>
      <style>{`
        .reveal-page { position: relative; z-index: 1; background: var(--ink, #0b0b0d); }
        .reveal-footer { position: sticky; bottom: 0; z-index: 0; overflow: hidden; color: var(--paper, #f4f4f7); border-top: 1px solid var(--hair, #232328); }
        .reveal-footer .reveal-grain { position: absolute; inset: 0; opacity: .45;
          -webkit-mask-image: linear-gradient(180deg, transparent 0%, #000 55%); mask-image: linear-gradient(180deg, transparent 0%, #000 55%); }
        .reveal-footer .reveal-in { position: relative; max-width: 1400px; margin: 0 auto; padding: 96px 16px 32px; display: grid; gap: 48px; }
        @media (min-width: 720px) { .reveal-footer .reveal-in { padding: 22vh 40px 40px; min-height: 60vh; align-content: end; } }
        .reveal-footer .reveal-word { display: block; width: 100%; height: auto; overflow: visible; }
        .reveal-footer .reveal-base { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; font-family: var(--font-plex-mono), ui-monospace, monospace; font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: rgba(244,244,247,.75); }
        @media (prefers-reduced-motion: reduce) { .reveal-footer { position: relative; } }
      `}</style>
    </footer>
  );
}
