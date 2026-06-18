'use client';

// Client wrapper doing the dynamic({ ssr: false }) load — same pattern as the
// old hex-3d-mount.tsx. Keeps page.tsx a Server Component (Next 16 forbids
// ssr:false inside Server Components) so the static landing streams without
// pulling three.js into the initial bundle.

import dynamic from 'next/dynamic';

const JourneyCanvas = dynamic(() => import('./journey-canvas'), {
  ssr: false,
  loading: () => <div className="pt-journey-stage" style={{ position: 'absolute', inset: 0 }} />,
});

export default function JourneyMount() {
  return <JourneyCanvas />;
}
