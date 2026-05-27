'use client';

// Sticky tab bar for the right scrollable column. Each tab is anchored to
// a section by id; the bar highlights the section currently in view using
// IntersectionObserver (no scroll-listener thrash). Click jumps the right
// pane to the section. Plain DOM scroll, no router involvement.

import { useEffect, useState } from 'react';

export interface Tab {
  id: string;
  label: string;
  href?: string;       // external (only the "SIGN-IN" / "DASHBOARD" tab uses this)
}

interface Props {
  tabs: Tab[];
  scrollRoot: React.RefObject<HTMLElement | null>;
}

export default function ScrollSpyTabs({ tabs, scrollRoot }: Props) {
  const [active, setActive] = useState<string>(tabs[0]?.id ?? '');

  useEffect(() => {
    const root = scrollRoot.current;
    if (!root) return;

    const sections = tabs
      .filter(t => !t.href)
      .map(t => document.getElementById(t.id))
      .filter((el): el is HTMLElement => !!el);

    if (sections.length === 0) return;

    // Top-edge tracking — section becomes "active" when its top hits the
    // sticky bar (60px down from the scroll root). rootMargin: -60px top,
    // -55% bottom means at most one section is in the trigger band at a
    // time, which avoids the wobble you'd get from intersection ratios.
    const io = new IntersectionObserver(
      entries => {
        // Take the first entry that's currently intersecting; if none are,
        // fall back to the section whose top is closest above the band.
        const hit = entries.find(e => e.isIntersecting);
        if (hit) { setActive(hit.target.id); return; }
      },
      { root, rootMargin: '-60px 0px -55% 0px', threshold: 0 },
    );

    sections.forEach(s => io.observe(s));
    return () => io.disconnect();
  }, [tabs, scrollRoot]);

  const jump = (t: Tab) => {
    if (t.href) { window.location.href = t.href; return; }
    const root = scrollRoot.current;
    const target = document.getElementById(t.id);
    if (!root || !target) return;
    const targetTop = target.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    root.scrollTo({ top: targetTop - 60, behavior: 'smooth' });
  };

  return (
    <div className="pt-frame-b flex sticky top-0 z-20" style={{ background: 'rgba(10,10,12,0.92)', backdropFilter: 'blur(8px)' }}>
      {tabs.map(t => (
        <button
          key={t.id}
          onClick={() => jump(t)}
          data-active={active === t.id}
          className="pt-tab pt-frame-r"
          style={{ borderRightColor: 'var(--pt-800)' }}
        >
          {t.label}
          {t.href && <span style={{ marginLeft: 6, color: 'var(--pt-700)' }}>↗</span>}
        </button>
      ))}
    </div>
  );
}
