import type { InferPageType } from 'fumadocs-core/source';
import type { source } from '@/lib/source';

// Per-page Open Graph image descriptor. The url points at the route handler in
// app/docs-og/[[...slug]]/route.tsx, which renders a branded 1200x630 PNG.
// Keyed by the page's own slug array so it stays in lock-step with the route.
export function getPageImage(page: InferPageType<typeof source>) {
  const slugs = page.slugs ?? [];
  return {
    url: `/docs-og/${slugs.join('/')}`,
    width: 1200,
    height: 630,
  };
}
