// The brand system's own faces, scoped to /brand until the switch-over:
// Michroma for the PLATINUM wordmark, Instrument Serif italic for the
// editorial accent. JetBrains Mono and Inter still come from the root layout.
// Syncopate and Unbounded are loaded only for the wordmark exploration panel.

import { Michroma, Instrument_Serif, Syncopate, Unbounded } from 'next/font/google';
import './_kit/brand.css';

const michroma = Michroma({ subsets: ['latin'], weight: '400', variable: '--font-michroma', display: 'swap' });
const instrument = Instrument_Serif({ subsets: ['latin'], weight: '400', style: ['normal', 'italic'], variable: '--font-instrument', display: 'swap' });
const syncopate = Syncopate({ subsets: ['latin'], weight: '700', variable: '--font-syncopate', display: 'swap' });
const unbounded = Unbounded({ subsets: ['latin'], weight: '500', variable: '--font-unbounded', display: 'swap' });

export default function BrandLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${michroma.variable} ${instrument.variable} ${syncopate.variable} ${unbounded.variable}`}>{children}</div>;
}
