// /llms-full.txt — the entire documentation corpus as one markdown file, for
// pasting into a model's context or feeding a retrieval index.
import { source } from '@/lib/source';
import { getLLMText } from '@/lib/llms';

export const revalidate = false;

export async function GET() {
  const pages = source.getPages();
  const parts = await Promise.all(pages.map((p) => getLLMText(p)));
  return new Response(parts.join('\n\n---\n\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
