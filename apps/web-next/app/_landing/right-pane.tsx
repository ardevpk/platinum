'use client';

// Right-side scrollable pane — owns its own scroll container so the left
// aside stays fixed on desktop. The sticky tab bar tracks the current
// section via IntersectionObserver against this scroll root.

import { useRef } from 'react';
import ScrollSpyTabs, { type Tab } from './scroll-spy-tabs';

const TABS: Tab[] = [
  { id: 'readme',       label: 'README'       },
  { id: 'features',     label: 'Features'     },
  { id: 'benchmarks',   label: 'Benchmarks'   },
  { id: 'architecture', label: 'Architecture' },
];

const CTA = { label: 'Get Started', href: '/dashboard#login' };

export default function RightPane({ children }: { children: React.ReactNode }) {
  const scrollRef = useRef<HTMLElement | null>(null);

  return (
    <main
      ref={scrollRef}
      data-pt-scroll-target
      className="pt-right pt-scroll"
      style={{
        flex: '1 1 auto',
        height: '100vh',
        overflowY: 'auto',
        overflowX: 'hidden',
      }}
    >
      <ScrollSpyTabs tabs={TABS} cta={CTA} scrollRoot={scrollRef} />
      {children}
    </main>
  );
}
