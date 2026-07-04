import { source } from '@/lib/source';
import { DocsPage, DocsBody, DocsTitle, DocsDescription } from 'fumadocs-ui/page';
import defaultMdxComponents, { createRelativeLink } from 'fumadocs-ui/mdx';
import { OpenAPIPage } from '@/components/api-page';
import { DocsIndex } from '../index-page';
import { ApiIndex } from '../api-index';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await props.params;
  // /docs root — the designed landing, not a markdown page.
  if (!slug || slug.length === 0) return <DocsIndex />;
  // /docs/api is a folder of virtual pages with no index — designed one instead.
  if (slug.length === 1 && slug[0] === 'api') return <ApiIndex />;
  const page = source.getPage(slug);
  if (!page) notFound();

  // Virtual pages from the live OpenAPI spec: schema tables + playground.
  if (page.data && 'getOpenAPIPageProps' in page.data) {
    return (
      <DocsPage toc={page.data.toc} full>
        <DocsTitle>{page.data.title}</DocsTitle>
        <DocsBody>
          <OpenAPIPage {...(page.data as any).getOpenAPIPageProps()} />
        </DocsBody>
      </DocsPage>
    );
  }

  const MDX = (page.data as any).body;
  return (
    <DocsPage toc={(page.data as any).toc}>
      {page.data.title ? <DocsTitle>{page.data.title}</DocsTitle> : null}
      {page.data.description ? <DocsDescription>{page.data.description}</DocsDescription> : null}
      <DocsBody>
        <MDX
          components={{
            ...defaultMdxComponents,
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
  if (!slug || slug.length === 0) {
    return {
      title: 'Platinum — Documentation',
      description: 'Hardware-isolated sandboxes for AI agents. Guides and interactive API reference.',
    };
  }
  const page = source.getPage(slug);
  if (!page) return { title: 'Platinum — Docs' };
  return {
    title: `${page.data.title ?? slug.join('/')} — Platinum Docs`,
    description: page.data.description,
  };
}
