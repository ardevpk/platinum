// /brand/site/blog — the log, concept v5: a full page (no side pane) in the
// locked brand system. Long-form articles first, the changelog beneath.

import type { Metadata } from 'next';
import { Footer, Header } from './chrome';
import LogIndex from './log-index';
import './blog.css';

export const metadata: Metadata = {
  title: 'Log concept',
  description: 'How Platinum works: long-form articles and a changelog. A concept, not live.',
  robots: { index: false },
};

export default function LogConcept() {
  return (
    <div className="bb lg">
      <Header />
      <LogIndex />
      <Footer />
    </div>
  );
}
