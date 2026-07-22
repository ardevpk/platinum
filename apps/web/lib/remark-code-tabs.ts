import type { Root, Code, Parent, RootContent } from 'mdast'
import type { MdxJsxFlowElement, MdxJsxAttribute } from 'mdast-util-mdx-jsx'

/**
 * remark-code-tabs
 *
 * Collapses runs of 2+ CONSECUTIVE sibling fenced code blocks (nothing but
 * other code blocks between them in the parent's children array) into a single
 * Fumadocs `<Tabs>` component — but only when the run contains at least two
 * DISTINCT languages. A run that is all the same language is left untouched.
 *
 * Each block becomes a `<Tab value='...'>` wrapping the ORIGINAL `code` node
 * (lang + meta preserved) so Shiki highlighting still runs downstream.
 *
 * Emits real mdast MDX-JSX nodes (`mdxJsxFlowElement`), which fumadocs-mdx /
 * @mdx-js/mdx understands directly. The `items` prop is an expression
 * attribute carrying a hand-built estree so no runtime re-parse is required.
 *
 * Every generated group carries `groupId="language" persist`, so picking a
 * language in one group switches every group on the page and the choice
 * sticks across pages (localStorage). Labels are normalized (LABELS) so the
 * same language shares one tab value everywhere; Fumadocs ignores a synced
 * value that a given group doesn't offer, so partial groups stay safe.
 */

const LABELS: Record<string, string> = {
  // Four-surface docs convention: bash tabs are the pt CLI, curl tabs are the
  // raw REST API. (Labels only apply inside tab groups; standalone shell
  // blocks never render a label, so generic scripts are unaffected.)
  bash: 'CLI',
  sh: 'CLI',
  shell: 'CLI',
  zsh: 'CLI',
  console: 'CLI',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TypeScript',
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  py: 'Python',
  python: 'Python',
  json: 'JSON',
  jsonc: 'JSON',
  json5: 'JSON',
  go: 'Go',
  golang: 'Go',
  rust: 'Rust',
  rs: 'Rust',
  java: 'Java',
  rb: 'Ruby',
  ruby: 'Ruby',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  html: 'HTML',
  css: 'CSS',
  sql: 'SQL',
  curl: 'cURL',
  text: 'Text',
  plaintext: 'Text',
  txt: 'Text',
}

// Only these represent "the same call in a different client language" — the
// case where tabs help. Anything else in a run (JSON/text responses, YAML,
// output) means the blocks are sequential (request → response), NOT
// alternatives, so the whole run is left stacked.
const CLIENT_LANGS = new Set([
  'bash', 'sh', 'shell', 'zsh', 'console', 'curl',
  'ts', 'typescript', 'tsx', 'js', 'javascript', 'jsx', 'mjs', 'node',
  'py', 'python', 'go', 'golang', 'ruby', 'rb', 'php', 'java', 'csharp', 'cs', 'rust', 'rs',
]);

function labelFor(lang?: string | null): string {
  const l = (lang || '').toLowerCase().trim()
  if (!l) return 'Text'
  if (LABELS[l]) return LABELS[l]
  return l.charAt(0).toUpperCase() + l.slice(1)
}

/** Build an `items={[...]}` expression attribute with a matching estree. */
function arrayAttr(name: string, values: string[]): MdxJsxAttribute {
  const expr = '[' + values.map((v) => JSON.stringify(v)).join(', ') + ']'
  const estree = {
    type: 'Program',
    sourceType: 'module',
    body: [
      {
        type: 'ExpressionStatement',
        expression: {
          type: 'ArrayExpression',
          elements: values.map((v) => ({
            type: 'Literal',
            value: v,
            raw: JSON.stringify(v),
          })),
        },
      },
    ],
  }
  return {
    type: 'mdxJsxAttribute',
    name,
    value: {
      type: 'mdxJsxAttributeValueExpression',
      value: expr,
      // estree types come from the `estree` package; cast to avoid the dep.
      data: { estree: estree as unknown as never },
    },
  }
}

// ```curl is our docs convention for the REST-API surface, not a real Shiki
// grammar — after the label is derived from the original lang, hand Shiki
// bash so highlighting works. Applied to grouped AND ungrouped code nodes.
function normalizeLang(code: Code): void {
  if ((code.lang || '').toLowerCase().trim() === 'curl') code.lang = 'bash'
}

function tabNode(value: string, code: Code): MdxJsxFlowElement {
  return {
    type: 'mdxJsxFlowElement',
    name: 'Tab',
    attributes: [{ type: 'mdxJsxAttribute', name: 'value', value }],
    children: [code],
  }
}

/**
 * Build a `<Tabs>` for a run of code blocks, or return null to leave the run
 * untouched (fewer than 2 distinct languages, or fewer than 2 resulting tabs).
 */
function groupRun(run: Code[]): MdxJsxFlowElement | null {
  const langs = run.map((c) => (c.lang || '').toLowerCase().trim())
  // Every block must be a client language — a JSON/text/YAML response in the
  // run means these are sequential (request → response), so leave them stacked.
  if (!langs.every((l) => CLIENT_LANGS.has(l))) return null
  const distinct = new Set(langs.filter(Boolean))
  // Only group when the languages actually differ. All-same-language runs
  // (and runs where nothing is labeled) are left as-is.
  if (distinct.size < 2) return null

  const seen: Record<string, number> = {}
  const items: string[] = []
  const tabs: MdxJsxFlowElement[] = []

  for (const code of run) {
    const base = labelFor(code.lang)
    const n = (seen[base] = (seen[base] || 0) + 1)
    const label = n === 1 ? base : `${base} ${n}`
    items.push(label)
    normalizeLang(code)
    tabs.push(tabNode(label, code))
  }

  if (tabs.length < 2) return null

  return {
    type: 'mdxJsxFlowElement',
    name: 'Tabs',
    attributes: [
      arrayAttr('items', items),
      // Sync every language group on the page + persist across pages.
      { type: 'mdxJsxAttribute', name: 'groupId', value: 'language' },
      { type: 'mdxJsxAttribute', name: 'persist', value: null },
    ],
    children: tabs,
  }
}

/** Scan one parent's children, replacing qualifying code runs in place. */
function processParent(parent: Parent): void {
  const kids = parent.children
  if (!Array.isArray(kids) || kids.length < 2) return

  const out: RootContent[] = []
  let i = 0
  while (i < kids.length) {
    const node = kids[i]
    if (node && node.type === 'code') {
      // Extend the run over consecutive code siblings.
      let j = i
      while (j < kids.length && kids[j] && kids[j].type === 'code') j++
      const run = kids.slice(i, j) as Code[]
      if (run.length >= 2) {
        const grouped = groupRun(run)
        if (grouped) {
          out.push(grouped)
          i = j
          continue
        }
      }
      for (let k = i; k < j; k++) out.push(kids[k])
      i = j
      continue
    }
    out.push(node)
    i++
  }

  parent.children = out
}

function walk(node: unknown): void {
  if (!node || typeof node !== 'object') return
  const anyNode = node as { children?: unknown }
  if (!Array.isArray(anyNode.children)) return
  processParent(node as Parent)
  for (const child of (node as Parent).children) walk(child)
}

// Normalize EVERY code node, grouped or not. `curl` is a docs convention, not a
// Shiki grammar, so any fence that reaches the highlighter still carrying it
// throws "Language `curl` not found" and fails the whole build.
//
// This used to run only inside buildGroup's loop, which bails when a run has
// fewer than two fences, so a STANDALONE ```curl was never rewritten. Every
// existing curl fence happened to sit next to a ts/python sibling, so the gap
// stayed invisible until the first lone one was written.
function normalizeAllLangs(node: unknown): void {
  if (!node || typeof node !== 'object') return
  const anyNode = node as { type?: string; children?: unknown }
  if (anyNode.type === 'code') normalizeLang(node as Code)
  if (Array.isArray(anyNode.children)) {
    for (const child of anyNode.children as unknown[]) normalizeAllLangs(child)
  }
}

export default function remarkCodeTabs() {
  return (tree: Root): void => {
    try {
      walk(tree)
    } catch {
      // Never break the build on an unexpected tree shape.
    }
    // Deliberately outside the try: a fence left as `curl` is a hard build
    // failure downstream in Shiki, so swallowing an error here would only move
    // the crash somewhere less legible.
    normalizeAllLangs(tree)
  }
}
