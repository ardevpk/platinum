import { docs } from '@/.source/server';
import { loader } from 'fumadocs-core/source';

// Page tree + lookup for the guides. `/docs/api` (the Scalar reference) is a
// plain static route outside this source — linked from the layout nav.
export const source = loader({
  baseUrl: '/docs',
  source: docs.toFumadocsSource(),
});
