// /brand/site/blog/[slug] — one article. Static per slug, noindex like the rest
// of the concept; an old slug redirects to the article that absorbed it.

import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { ALIASES, ARTICLES, article } from '../articles';
import ArticleView from '../article-view';
import LogChrome from '../chrome';
import '../blog.css';

export function generateStaticParams() {
  return [...ARTICLES.map((a) => a.slug), ...Object.keys(ALIASES)].map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const slug = (await params).slug;
  const a = article(ALIASES[slug] ?? slug);
  return { title: a ? a.title : 'Log', description: a?.dek, robots: { index: false } };
}

export default async function ArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const slug = (await params).slug;
  if (ALIASES[slug]) permanentRedirect(`/brand/site/blog/${ALIASES[slug]}`);
  const a = article(slug);
  if (!a) notFound();
  return (
    <LogChrome>
      <ArticleView a={a} />
    </LogChrome>
  );
}
