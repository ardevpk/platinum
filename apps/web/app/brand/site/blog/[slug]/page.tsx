// /brand/site/blog/[slug] — one long-form article. Static per slug; drafts,
// so noindex like the rest of the concept.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ARTICLES, article } from '../articles';
import ArticleView from '../article-view';
import { Footer, Header } from '../chrome';
import '../blog.css';

export function generateStaticParams() {
  return ARTICLES.map((a) => ({ slug: a.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const a = article((await params).slug);
  return { title: a ? `${a.title} — log concept` : 'Log concept', description: a?.dek, robots: { index: false } };
}

export default async function ArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const a = article((await params).slug);
  if (!a) notFound();
  return (
    <div className="bb lg">
      <Header />
      <ArticleView a={a} />
      <Footer />
    </div>
  );
}
