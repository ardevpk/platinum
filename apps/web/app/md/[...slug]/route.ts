// Raw markdown for a single page — the "View as Markdown" target and the source
// for the copy-for-LLM button. Served under /md/* to avoid the /docs/*.md
// rewrite (which proxies to the control plane's raw repo files).
import { source } from '@/lib/source';
import { getLLMText } from '@/lib/llms';
import { notFound } from 'next/navigation';

export const revalidate = false;

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();
  const text = await getLLMText(page);
  return new Response(text, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
}
