// LLM-facing text for the docs. Every page reduces to a titled markdown block;
// the guides are already plain .md so getText('raw') is the source itself, and
// OpenAPI virtual pages fall back to their bundled schema JSON.
import { source } from '@/lib/source';
import type { InferPageType } from 'fumadocs-core/source';

export async function getLLMText(page: InferPageType<typeof source>): Promise<string> {
  const data: any = page.data;
  const header =
    `# ${data.title ?? page.url}\n` +
    (data.description ? `${data.description}\n` : '') +
    `URL: ${page.url}\n`;
  if (typeof data.getText === 'function') {
    let body: string = await data.getText('raw').catch(() => '');
    // The header already carries title/description — drop the raw frontmatter
    // block so the copied markdown doesn't state them twice.
    body = body.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    if (body.trim()) return `${header}\n${body.trimStart()}`;
  }
  if (typeof data.getSchema === 'function') {
    return `${header}\n\`\`\`json\n${JSON.stringify(data.getSchema().bundled, null, 2)}\n\`\`\``;
  }
  return header;
}
