'use client';

// Two tiny client-side probes from the original landing page:
//   1. /v1/auth/config → if `signupsOpen`, reveal the "Create an account" CTA.
//   2. /api/auth/get-session → if signed in, swap "Sign in" CTAs to "Dashboard".
// Edits DOM by id (same selectors the static page used) so the server-rendered
// markup stays in app/page.tsx unchanged.

import { useEffect } from 'react';

export default function LandingCtaProbe() {
  useEffect(() => {
    fetch('/v1/auth/config')
      .then(r => (r.ok ? r.json() : null))
      .then(j => {
        if (j && j.signupsOpen) {
          document.getElementById('hero-signup')?.classList.remove('hidden');
        }
      })
      .catch(() => {});

    fetch('/api/auth/get-session', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : null))
      .then(s => {
        if (!s?.user) return;
        const navCta = document.getElementById('nav-cta') as HTMLAnchorElement | null;
        if (navCta) { navCta.textContent = 'Dashboard →'; navCta.href = '/dashboard'; }
        const heroCta = document.getElementById('hero-cta-primary') as HTMLAnchorElement | null;
        if (heroCta) { heroCta.textContent = 'Open dashboard'; heroCta.href = '/dashboard'; }
        document.getElementById('hero-signup')?.classList.add('hidden');
      })
      .catch(() => {});
  }, []);

  return null;
}
