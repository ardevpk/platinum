'use client';

// The right, scrolling column of the homepage concept: the live landing's
// RightPane (app/_landing/right-pane.tsx) with this page's tabs. It drives
// the left-pane journey the same way: Lenis on desktop, window scroll on
// tablet/phone, plain scroll under reduced motion.

import { useEffect, useRef } from 'react';
import Lenis from 'lenis';
import ScrollSpyTabs, { type Tab } from '../../../_landing/scroll-spy-tabs';
import { setLenis, setProgress } from '../../../_landing/journey-store';

const TABS: Tab[] = [
  { id: 'readme', label: 'README' },
  { id: 'sandboxes', label: 'Sandboxes', short: 'Sbx' },
  { id: 'volumes', label: 'Volumes', short: 'Vol' },
  { id: 'inference', label: 'Inference', short: 'Inf' },
  { id: 'pricing', label: 'Pricing', short: 'Price' },
  { id: 'docs', label: 'Docs', href: '/docs' },
];

const CTA = { label: 'Sign in', href: '/dashboard#login' };

export default function SitePane({ children }: { children: React.ReactNode }) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const wrapper = scrollRef.current;
    const content = contentRef.current;
    if (!wrapper || !content) return;

    if (window.matchMedia('(max-width: 1279px)').matches) {
      const onScroll = () => {
        const limit = document.documentElement.scrollHeight - window.innerHeight;
        setProgress(limit > 0 ? window.scrollY / limit : 0);
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => window.removeEventListener('scroll', onScroll);
    }

    const publish = (scroll: number, limit: number) => setProgress(limit > 0 ? scroll / limit : 0);

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const onScroll = () => publish(wrapper.scrollTop, wrapper.scrollHeight - wrapper.clientHeight);
      wrapper.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => wrapper.removeEventListener('scroll', onScroll);
    }

    const lenis = new Lenis({ wrapper, content, lerp: 0.09, wheelMultiplier: 1 });
    setLenis(lenis as unknown as Parameters<typeof setLenis>[0]);
    lenis.on('scroll', ({ scroll, limit }: { scroll: number; limit: number }) => publish(scroll, limit));
    let raf = 0;
    const loop = (t: number) => { lenis.raf(t); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); setLenis(null); lenis.destroy(); };
  }, []);

  return (
    <main ref={scrollRef} data-pt-scroll-target className="pt-right pt-scroll"
      style={{ flex: '1 1 auto', height: '100vh', overflowY: 'auto', overflowX: 'hidden' }}>
      <div ref={contentRef}>
        <div className="pt-mobile-content">
          <ScrollSpyTabs tabs={TABS} cta={CTA} scrollRoot={scrollRef} />
          {children}
        </div>
      </div>
    </main>
  );
}
