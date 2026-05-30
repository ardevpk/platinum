// Builds the Scalar document: the live OpenAPI 3.1 spec from the control plane,
// enriched with the hand-written markdown guides so the whole docs site lives in
// one reference. Runs server-side (RSC) — no client waterfall — and is fail-safe:
// if the API is unreachable we fall back to pointing Scalar straight at the spec
// URL so the page still renders.
//
// Single source of truth for the prose stays the markdown in repo `docs/*.md`,
// served by the API at `/docs/<slug>.md`. We never copy it into this app.

const API = process.env.NEXT_PUBLIC_API_ORIGIN ?? 'https://api.platinum.dev';
const REVALIDATE = 300; // 5 min — matches the spec's own cache-control

// Guides that are conceptual (no dedicated operation tag) get folded into the
// reference intro (`info.description`), in this order. The intro always renders,
// so nothing here can silently disappear.
const CONCEPT = ['quickstart', 'auth', 'networking', 'persistence', 'virtio-fs', 'agents', 'sdks'] as const;

// Operation-bearing tags, in sidebar order, each optionally fronted by a guide
// (`guide` = the docs/<slug>.md whose prose becomes the tag's section intro).
// Every tag that carries operations MUST appear here and in a group below, or
// Scalar's x-tagGroups hides it.
const TAGS: { name: string; display: string; guide?: string }[] = [
  { name: 'sandboxes', display: 'Sandboxes', guide: 'sandboxes' },
  { name: 'files',     display: 'Files',     guide: 'exec-files' },
  { name: 'sessions',  display: 'Sessions' },
  { name: 'git',       display: 'Git',       guide: 'git' },
  { name: 'templates', display: 'Templates', guide: 'templates' },
  { name: 'webhooks',  display: 'Webhooks',  guide: 'webhooks' },
  { name: 'volumes',   display: 'Volumes' },
  { name: 'ops',       display: 'Platform' },
];

const TAG_GROUPS = [
  { name: 'Compute units',     tags: ['sandboxes', 'files', 'sessions', 'git'] },
  { name: 'Build & integrate', tags: ['templates', 'webhooks', 'volumes'] },
  { name: 'Platform',          tags: ['ops'] },
];

// Where each guide ends up, so its cross-links (`sandboxes.md`, `auth.md#x`) can
// be rewritten to the matching Scalar anchor. Concept guides anchor to their
// intro heading; resource guides anchor to their tag.
const ANCHOR: Record<string, string> = {
  README: '#description',
  ...Object.fromEntries(CONCEPT.map((s) => [s, `#description/${s}`])),
  ...Object.fromEntries(TAGS.filter((t) => t.guide).map((t) => [t.guide!, `#tag/${t.name}`])),
};

const GH = 'https://github.com/kubet/platinum/blob/main';

// Rewrite markdown links so in-doc navigation works inside the single Scalar
// document: local `*.md` → in-page anchors; repo-level files → GitHub.
function rewriteLinks(md: string): string {
  return md.replace(/\]\(([^)]+)\)/g, (whole, href: string) => {
    // repo root files (../DEPLOY.md, ../SECURITY.md) and docs/ extras
    if (/^\.\.\/[A-Z]/.test(href)) return `](${GH}/${href.replace(/^\.\.\//, '')})`;
    if (/^(LIMITATIONS|FEATURES|POSITIONING|SCALEWAY-INTEGRATION)\.md/i.test(href)) return `](${GH}/docs/${href})`;
    const m = href.match(/^([a-z0-9_-]+)\.md(?:#.*)?$/i);
    if (m && ANCHOR[m[1]]) return `](${ANCHOR[m[1]]})`;
    return whole;
  });
}

async function fetchText(path: string): Promise<string> {
  try {
    const r = await fetch(`${API}${path}`, { next: { revalidate: REVALIDATE } });
    return r.ok ? await r.text() : '';
  } catch {
    return '';
  }
}

export type Source = { content: Record<string, any> } | { url: string };

/**
 * Returns the Scalar configuration `source` (a `content` object on success, or a
 * `url` fallback). Never throws.
 */
export async function buildSpec(): Promise<Source> {
  try {
    const r = await fetch(`${API}/openapi.json`, { next: { revalidate: REVALIDATE } });
    if (!r.ok) return { url: '/openapi.json' };
    const spec: any = await r.json();

    const slugs = ['README', ...CONCEPT, ...TAGS.filter((t) => t.guide).map((t) => t.guide!)];
    const md = Object.fromEntries(
      await Promise.all(slugs.map(async (s) => [s, rewriteLinks(await fetchText(`/docs/${s}.md`))] as const)),
    );

    // intro = overview + the conceptual guides, each its own heading section
    const intro = [md.README, ...CONCEPT.map((s) => md[s])].filter(Boolean).join('\n\n');
    if (intro) spec.info = { ...spec.info, description: intro };

    spec.tags = TAGS.map((t) => ({
      name: t.name,
      'x-displayName': t.display,
      ...(t.guide && md[t.guide] ? { description: md[t.guide] } : {}),
    }));
    spec['x-tagGroups'] = TAG_GROUPS;

    return { content: spec };
  } catch {
    return { url: '/openapi.json' };
  }
}
