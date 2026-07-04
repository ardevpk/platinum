// Docs — Scalar API reference, server-built from the live OpenAPI 3.1 spec plus
// the repo's markdown guides (see _docs/build-spec.ts). Replaces the old custom
// marked + highlight.js SPA: one searchable, interactive reference with try-it.

import type { Metadata } from 'next';
import { buildSpec } from '../_docs/build-spec';
import ScalarDocs from '../_docs/scalar-docs';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Platinum — Docs & API Reference',
  description: 'Hardware-isolated sandboxes for AI agents — Cloud Hypervisor microVMs on bare metal. Drop-in for the E2B and Daytona SDKs.',
};

export default async function DocsPage() {
  const source = await buildSpec();
  return <ScalarDocs source={source} />;
}
