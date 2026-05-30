'use client';

// Client mount for the Scalar API reference. Scalar's React wrapper renders an
// empty <div> and mounts a Vue app in a useEffect — it's inherently client-side,
// so there's nothing to SSR/prerender. We import it statically (ships in the
// route chunk, no extra client-load gap) and sit it on the platinum deep-black
// so the sub-second mount blends in instead of flashing a "loading" message.
//
// Try-it targets a relative `/` server, so requests ride the same-origin rewrite
// proxy (next.config.ts) to the control plane and the pt.session_token cookie
// goes along.

import { ApiReferenceReact } from '@scalar/api-reference-react';
import type { Source } from './build-spec';
import { PLATINUM_CSS } from './theme';
import '@scalar/api-reference-react/style.css';

export default function ScalarDocs({ source }: { source: Source }) {
  return (
    <div style={{ minHeight: '100vh', background: '#0a0a0c' }}>
      <ApiReferenceReact
        configuration={{
          ...source,
          theme: 'default',
          forceDarkModeState: 'dark',
          hideDarkModeToggle: true,
          withDefaultFonts: true,
          customCss: PLATINUM_CSS,
          servers: [{ url: '/', description: 'Production' }],
          metaData: {
            title: 'Platinum — Docs & API Reference',
            description: 'Hardware-isolated sandboxes for AI agents. Drop-in for the E2B and Daytona SDKs.',
          },
        }}
      />
    </div>
  );
}
