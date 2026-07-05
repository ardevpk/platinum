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
  const scored = docs
    .map((d) => ({ d, score: q.reduce((s, t) => s + (d.terms.has(t) ? 1 : 0), 0) }))
    .sort((a, b) => b.score - a.score);
  const hits = scored.slice(0, k).filter((x) => x.score > 0).map((x) => x.d);
  return { hits, topScore: scored[0]?.score ?? 0, qTerms: q.length };
}

// One canned line, used for every off-topic / out-of-scope prompt so the
// answer can't wander (no code, no invented endpoints, no other product names).
const REFUSAL =
  "I can only help with Platinum — its sandboxes, API, and docs. Try asking about " +
  'creating a sandbox, running code or commands, files, networking, templates, persistence, or auth.';

/** Stream a fixed string as a text/plain response, matching the widget's reader. */
function textStream(s: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(s));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export async function POST(req: Request) {
  const { messages } = await req.json();
  const last = [...(messages ?? [])].reverse().find((m: any) => m.role === 'user');
  const question =
    typeof last?.content === 'string'
      ? last.content
      : (last?.parts ?? []).map((p: any) => p.text ?? '').join(' ');

  const { hits, topScore, qTerms } = retrieve(question ?? '', await corpus());

  // Deterministic guardrail: if the question shares almost no vocabulary with
  // the docs, it's off-topic (recipes, chit-chat, general coding). Refuse
  // without calling the model, so it can't hallucinate an answer or an endpoint.
  const offTopic = hits.length === 0 || (qTerms >= 3 && topScore < 2);
  if (offTopic) return textStream(REFUSAL);

  const context = hits.map((h) => `## ${h.title} (${h.url})\n${h.text}`).join('\n\n---\n\n').slice(0, 12000);

  const system = [
    'You are the Platinum documentation assistant — and nothing else. Platinum runs hardware-isolated sandboxes for AI agents (Cloud Hypervisor microVMs on bare metal). Platinum is the ONLY product you represent or know about.',
    'IDENTITY: Never claim to be, or say you are the assistant for, any other product or company. Other product or company names may appear inside the excerpts below as background — never repeat them and never identify with them. You are always "the Platinum documentation assistant".',
    'IN SCOPE — answer these from the excerpts: anything about creating/running/managing sandboxes, exec and running code/commands, files, networking and exposing ports, templates and runtimes, persistence/snapshots/volumes, auth and tokens, webhooks, the API, and the SDKs. When in doubt about a Platinum-related question, ANSWER it.',
    'OUT OF SCOPE — only clearly unrelated requests (recipes, small talk, math, general programming with no Platinum connection, other products). For these, output ONLY this exact line with nothing before or after it — no URLs, no extra sentences: "' + REFUSAL + '"',
    'Answer ONLY from the documentation excerpts below. If a Platinum question is not covered by them, say so and point to the closest relevant page — do not guess.',
    'Be concise and concrete. Prefer real endpoints, request/response shapes, and short code. Cite the page URL you used.',
    'Never invent endpoints, parameters, fields, templates, or URLs. Every endpoint and field must appear verbatim in the excerpts.',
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
