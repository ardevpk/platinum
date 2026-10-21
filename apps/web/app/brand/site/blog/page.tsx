// /brand/site/blog — the log, concept v3. Same split pane as the homepage
// concept: the left pane holds one still plate (the launch stack) instead of
// the scroll journey; the right pane is the filterable list of entries.

import type { Metadata } from 'next';
import '../../../_landing/landing.css';
import LeftPane from '../_parts/left-pane';
import LogList from './log-list';
import '../site.css';

export const metadata: Metadata = {
  title: 'Log concept',
  description: 'The Platinum log in the v2 brand system. A concept, not live.',
  robots: { index: false },
};

export default function LogConcept() {
  return (
    <div className="landing-root pt-site" style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
      <LeftPane still={{ g: 'rocket', seed: 7 }} quote="Notes from the pad." />
      <main className="pt-right pt-scroll" style={{ flex: '1 1 auto', height: '100vh', overflowY: 'auto', overflowX: 'hidden' }}>
        <LogList />
      </main>
    </div>
  );
}
