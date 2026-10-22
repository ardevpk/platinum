// The site's faces: Geist for headlines and text, IBM Plex Mono for labels,
// tabs and code, Doto for readouts. JetBrains Mono and Inter still come from
// the root layout for the docs and dashboard. brand.css carries the plate and
// kit styles the site's visuals share with /brand.

import { Doto, Geist, IBM_Plex_Mono } from 'next/font/google';
import '../brand/_kit/brand.css';

const doto = Doto({ subsets: ['latin'], weight: 'variable', axes: ['ROND'], variable: '--font-doto', display: 'swap' });
const geist = Geist({ subsets: ['latin'], variable: '--font-geist', display: 'swap' });
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono', display: 'swap' });

export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${doto.variable} ${geist.variable} ${plexMono.variable}`}>{children}</div>;
}
