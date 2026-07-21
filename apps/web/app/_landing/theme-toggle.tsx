'use client';

// Light/dark switcher — bottom row of the left pane (better-auth position).
// Sets data-pt-theme on <html>; the pre-paint inline script in page.tsx reads
// the same localStorage key so a reload never flashes the wrong theme.
// Dark is the default and the attribute is only present in light mode.

import { useEffect, useState } from 'react';

const KEY = 'pt-theme';

export default function ThemeToggle() {
  const [light, setLight] = useState(false);

  useEffect(() => {
    setLight(document.documentElement.getAttribute('data-pt-theme') === 'light');
  }, []);

  const toggle = () => {
    const next = !light;
    setLight(next);
    if (next) document.documentElement.setAttribute('data-pt-theme', 'light');
    else document.documentElement.removeAttribute('data-pt-theme');
    try { localStorage.setItem(KEY, next ? 'light' : 'dark'); } catch { /* private mode */ }
  };

  return (
    <button
      type="button"
      className="pt-theme-toggle"
      onClick={toggle}
      aria-label={light ? 'Switch to dark mode' : 'Switch to light mode'}
      title={light ? 'Dark mode' : 'Light mode'}
    >
      ◐
    </button>
  );
}
