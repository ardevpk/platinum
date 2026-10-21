// The brand system's own faces, scoped to /brand until the switch-over:
// Doto, the dot-matrix readout face (sub-brand suffixes, telemetry, the one
// accent phrase per page). The wordmark is drawn, not typeset, so it needs no
// font. JetBrains Mono and Inter still come from the root layout.
// Syncopate, Unbounded and Michroma load only for the wordmark exploration.

import { Doto, Michroma, Syncopate, Unbounded } from 'next/font/google';
import './_kit/brand.css';

const doto = Doto({ subsets: ['latin'], weight: 'variable', axes: ['ROND'], variable: '--font-doto', display: 'swap' });
const michroma = Michroma({ subsets: ['latin'], weight: '400', variable: '--font-michroma', display: 'swap' });
const syncopate = Syncopate({ subsets: ['latin'], weight: '400', variable: '--font-syncopate', display: 'swap' });
const unbounded = Unbounded({ subsets: ['latin'], weight: '300', variable: '--font-unbounded', display: 'swap' });

export default function BrandLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${doto.variable} ${michroma.variable} ${syncopate.variable} ${unbounded.variable}`}>{children}</div>;
}
