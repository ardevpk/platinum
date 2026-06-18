'use client';

// Right-side scrollable pane — owns its own scroll container so the left
// aside stays fixed on desktop. The sticky tab bar tracks the current
// section via IntersectionObserver against this scroll root.
//
// It's also the scroll DRIVER for the left-pane WebGL journey: a Lenis
// instance gives inertial smooth scroll on this element and publishes the
// normalised progress (scroll / limit) into journey-store, which the canvas
// reads each frame. Reduced-motion users get a plain scroll listener instead.

import { useEffect, useRef } from 'react';
import Lenis from 'lenis';
import ScrollSpyTabs, { type Tab } from './scroll-spy-tabs';
import { setProgress, setLenis } from './journey-store';

const TABS: Tab[] = [
  { id: 'readme',       label: 'README'       },
  { id: 'features',     label: 'Features'     },
  { id: 'benchmarks',   label: 'Benchmarks'   },
  { id: 'architecture', label: 'Architecture' },
];

const CTA = { label: 'Get Started', href: '/dashboard#login' };

export default function RightPane({ children }: { children: React.ReactNode }) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const wrapper = scrollRef.current;
    const content = contentRef.current;
    if (!wrapper || !content) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      const onScroll = () => {
        const limit = wrapper.scrollHeight - wrapper.clientHeight;
        setProgress(limit > 0 ? wrapper.scrollTop / limit : 0);
      };
      wrapper.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => wrapper.removeEventListener('scroll', onScroll);
    }

    const lenis = new Lenis({
      wrapper,
      content,
      lerp: 0.09,
      wheelMultiplier: 1,
    });
    setLenis(lenis as unknown as Parameters<typeof setLenis>[0]);
    lenis.on('scroll', ({ scroll, limit }: { scroll: number; limit: number }) => {
      setProgress(limit > 0 ? scroll / limit : 0);
    });

    let raf = 0;
    const loop = (t: number) => {
      lenis.raf(t);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      setLenis(null);
      lenis.destroy();
    };
  }, []);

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
      <div ref={contentRef}>
        <ScrollSpyTabs tabs={TABS} cta={CTA} scrollRoot={scrollRef} />
        {children}
      </div>
    </main>
  );
}
