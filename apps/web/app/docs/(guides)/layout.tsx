// Fumadocs shell for the guides. Route group so /docs/api (the fullscreen
// Scalar reference) stays OUTSIDE this sidebar layout — it's linked from the
// nav instead. Dark-only to match the platinum theme (see docs.css).
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { source } from '@/lib/source';
import type { ReactNode } from 'react';
import './docs.css';

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RootProvider theme={{ forcedTheme: 'dark', defaultTheme: 'dark' }}>
      <DocsLayout
        tree={source.pageTree}
        nav={{ title: <span className="pt-docs-brand">PLATINUM</span> }}
        links={[
          { text: 'API Reference', url: '/docs/api' },
          { text: 'Dashboard', url: '/dashboard' },
        ]}
      >
        {children}
      </DocsLayout>
    </RootProvider>
  );
}
