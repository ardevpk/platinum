// Ask-AI backend. Free + self-hosted by default: talks to a local Ollama via
// its OpenAI-compatible endpoint. Point PT_AI_BASE_URL / PT_AI_MODEL at any
// OpenAI-compatible server (LM Studio, llama.cpp, a gateway) to swap the brain
// with zero code change. No paid keys required.
//
// Retrieval is dead-simple and in-process: score the docs corpus against the
// question by term overlap, stuff the top pages into the system prompt. Good
// enough for a site this size; no vector DB, no external service.
import { streamText } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { source } from '@/lib/source';
import { getLLMText } from '@/lib/llms';

export const maxDuration = 60;

const BASE_URL = process.env.PT_AI_BASE_URL ?? 'http://localhost:11434/v1';
const MODEL = process.env.PT_AI_MODEL ?? 'llama3.2:3b';

const provider = createOpenAICompatible({
  name: 'ollama',
  baseURL: BASE_URL,
  apiKey: process.env.PT_AI_API_KEY ?? 'ollama', // ignored by Ollama; some servers require any non-empty value
});

let corpusCache: { url: string; title: string; text: string; terms: Set<string> }[] | null = null;

async function corpus() {
  if (corpusCache) return corpusCache;
  const pages = source.getPages();
  corpusCache = await Promise.all(
    pages.map(async (p) => {
      const text = await getLLMText(p);
      return {
        url: p.url,
        title: String(p.data.title ?? p.url),
        text,
        terms: new Set(text.toLowerCase().match(/[a-z0-9_/]{3,}/g) ?? []),
      };
    }),
  );
  return corpusCache;
}

function retrieve(question: string, docs: Awaited<ReturnType<typeof corpus>>, k = 4) {
  const q = [...new Set(question.toLowerCase().match(/[a-z0-9_/]{3,}/g) ?? [])];
  return docs
    .map((d) => ({ d, score: q.reduce((s, t) => s + (d.terms.has(t) ? 1 : 0), 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .filter((x) => x.score > 0)
    .map((x) => x.d);
}

export async function POST(req: Request) {
  const { messages } = await req.json();
  const last = [...(messages ?? [])].reverse().find((m: any) => m.role === 'user');
  const question =
    typeof last?.content === 'string'
      ? last.content
      : (last?.parts ?? []).map((p: any) => p.text ?? '').join(' ');

  const hits = retrieve(question ?? '', await corpus());
  const context = hits.map((h) => `## ${h.title} (${h.url})\n${h.text}`).join('\n\n---\n\n').slice(0, 12000);

  const system = [
    'You are the Platinum documentation assistant. Platinum runs hardware-isolated sandboxes for AI agents (Cloud Hypervisor microVMs on bare metal).',
    'Answer ONLY from the documentation excerpts below. If the answer is not in them, say so and point to the closest relevant page.',
    'Be concise and concrete. Prefer real endpoints, request/response shapes, and short code. Cite the page URL you used.',
    'Never invent endpoints, parameters, or fields that are not in the excerpts.',
    'In code, use the $PT_API_URL and $PT_TOKEN placeholders — never write a literal hostname (there is no api.platinum.io or similar). Do not reference "Section N" or invent page names; cite only the "## Title (/url)" headers shown below.',
    '',
    '# Documentation excerpts',
    context || '(no matching pages found)',
  ].join('\n');

  try {
    const result = streamText({
      model: provider(MODEL),
      system,
      messages: (messages ?? []).map((m: any) => ({
        role: m.role,
        content:
          typeof m.content === 'string'
            ? m.content
            : (m.parts ?? []).map((p: any) => p.text ?? '').join(''),
      })),
    });
    // Plain text stream — the widget reads it with a raw fetch reader, so we
    // never depend on a specific useChat wire format.
    return result.toTextStreamResponse();
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        error: 'ai_backend_unreachable',
        detail: `No AI backend at ${BASE_URL}. Start Ollama (\`ollama serve\` + \`ollama pull ${MODEL}\`) or set PT_AI_BASE_URL to any OpenAI-compatible server.`,
      }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
  }
}
