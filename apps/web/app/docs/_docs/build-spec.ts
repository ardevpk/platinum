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

// Short, clean sidebar labels for the concept guides — their own H1s are long
// ("Persistence — pause/resume · fork · …") and clutter the nav.
const CONCEPT_TITLE: Record<string, string> = {
  quickstart: 'Quickstart',
  auth: 'Authentication',
  networking: 'Networking',
  persistence: 'Persistence',
  'virtio-fs': 'virtio-fs share',
  agents: 'AI agents',
  sdks: 'SDKs & CLI',
};

// Operation-bearing tags, in sidebar order, each optionally fronted by a guide
// (`guide` = the docs/<slug>.md whose prose becomes the tag's section intro).
// Every tag that carries operations MUST appear here and in a group below, or
// Scalar's x-tagGroups hides it.
const TAGS: { name: string; display: string; guide?: string }[] = [
  { name: 'sandboxes', display: 'Sandboxes', guide: 'sandboxes' },
  { name: 'files',     display: 'Files',     guide: 'exec-files' },
  // no 'sessions' tag: the session endpoints aren't implemented (no routes,
  // no guide) — an empty sidebar header would just advertise vaporware.
  { name: 'git',       display: 'Git',       guide: 'git' },
  { name: 'templates', display: 'Templates', guide: 'templates' },
  { name: 'webhooks',  display: 'Webhooks',  guide: 'webhooks' },
  { name: 'volumes',   display: 'Volumes' },
  { name: 'ops',       display: 'Platform' },
];

const TAG_GROUPS = [
  { name: 'Compute units',     tags: ['sandboxes', 'files', 'git'] },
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

// README's lead paragraph only — its "## Start here / Sandboxes / …" link list
// just duplicates the sidebar, so we drop it. Returns the prose under the H1.
const lead = (readme: string) => readme.split(/\n## /)[0].replace(/^#\s+.*\r?\n+/, '').trim();

// Replace a guide's first H1 with a clean title (keeps it as a sidebar entry).
const retitle = (md: string, title: string) => md.replace(/^#\s+.*(\r?\n)/, `# ${title}$1`);

// Drop a guide's leading H1 — used for tag descriptions, where the tag already
// carries the section title, so the H1 would just repeat it.
const stripH1 = (md: string) => md.replace(/^#\s+.*\r?\n+/, '');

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

    // intro = a tight overview, then each concept guide as its own clean section
    const intro = [
      lead(md.README),
      ...CONCEPT.map((s) => (md[s] ? retitle(md[s], CONCEPT_TITLE[s]) : '')),
    ].filter(Boolean).join('\n\n');
    if (intro) spec.info = { ...spec.info, description: intro };

    spec.tags = TAGS.map((t) => ({
      name: t.name,
      'x-displayName': t.display,
      ...(t.guide && md[t.guide] ? { description: stripH1(md[t.guide]) } : {}),
    }));
    spec['x-tagGroups'] = TAG_GROUPS;

    return { content: spec };
  } catch {
    return { url: '/openapi.json' };
  }
}
