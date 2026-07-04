import { source } from '@/lib/source';
import { DocsPage, DocsBody, DocsTitle } from 'fumadocs-ui/page';
import defaultMdxComponents, { createRelativeLink } from 'fumadocs-ui/mdx';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await props.params;
  // /docs root: the guides have no index page (README.md maps to /docs/README)
  // — land people on the quickstart.
  if (!slug || slug.length === 0) redirect('/docs/quickstart');
  const page = source.getPage(slug);
  if (!page) notFound();

  const MDX = page.data.body;
  return (
    <DocsPage toc={page.data.toc}>
      {page.data.title ? <DocsTitle>{page.data.title}</DocsTitle> : null}
      <DocsBody>
        <MDX
          components={{
            ...defaultMdxComponents,
            // Resolves in-repo relative links ([templates](templates.md)) to
            // their fumadocs page URLs.
            a: createRelativeLink(source, page),
          }}
        />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
  const { slug } = await props.params;
  const page = slug && slug.length > 0 ? source.getPage(slug) : undefined;
  if (!page) return { title: 'Platinum — Docs' };
  return { title: `${page.data.title ?? slug!.join('/')} — Platinum Docs`, description: page.data.description };
}
