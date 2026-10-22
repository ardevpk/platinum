'use client';

// The log's right column: the homepage's header (with the products menu)
// over the filterable list. A plain scroller — the log has no journey to drive.

import { useRef } from 'react';
import SiteHeader from '../_parts/site-header';

export default function LogPane({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLElement | null>(null);
  return (
    <main ref={ref} data-pt-scroll-target className="pt-right pt-scroll ps-blog"
      style={{ flex: '1 1 auto', height: '100vh', overflowY: 'auto', overflowX: 'hidden' }}>
      <div className="pt-mobile-content">
        <SiteHeader scrollRoot={ref} />
        {children}
      </div>
    </main>
  );
}
