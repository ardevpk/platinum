'use client';

// Client mount for the Scalar API reference. Loaded with ssr:false — Scalar
// touches `window` on render, and we already build the document server-side, so
// there's nothing to gain from SSR-ing it. Try-it requests target a relative
// `/` server, so they ride the same-origin rewrite proxy (next.config.ts) to
// the control plane and the `pt.session_token` cookie goes along.

import dynamic from 'next/dynamic';
import type { Source } from './build-spec';
import { PLATINUM_CSS } from './theme';
import '@scalar/api-reference-react/style.css';

const ApiReferenceReact = dynamic(
  () => import('@scalar/api-reference-react').then((m) => m.ApiReferenceReact),
  { ssr: false, loading: () => <div style={{ padding: 40, color: '#5e5e64', fontFamily: 'monospace' }}>loading reference…</div> },
);

export default function ScalarDocs({ source }: { source: Source }) {
  return (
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
  );
}
