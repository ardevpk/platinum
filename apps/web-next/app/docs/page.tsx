'use client';

// Docs — 1:1 port of apps/web/docs.html. Hash-routed markdown SPA with
// sidebar + sticky table-of-contents. Fetches /docs/<slug>.md from the API.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { marked } from 'marked';
import hljs from 'highlight.js/lib/core';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import bash from 'highlight.js/lib/languages/bash';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import go from 'highlight.js/lib/languages/go';
import yaml from 'highlight.js/lib/languages/yaml';
import ini from 'highlight.js/lib/languages/ini';
import plaintext from 'highlight.js/lib/languages/plaintext';
import './docs.css';

const h = React.createElement as any;

// Register languages once at module load (matches what docs.html did inline).
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('python',     python);
hljs.registerLanguage('bash',       bash);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json',       json);
hljs.registerLanguage('go',         go);
hljs.registerLanguage('yaml',       yaml);
hljs.registerLanguage('ini',        ini);
hljs.registerLanguage('plaintext',  plaintext);
// Aliases — register the same definition functions under shorter names.
// (hljs v11 getLanguage() returns parsed Language objects, not bindable
// definitions, so we re-register the imported definition directly.)
hljs.registerLanguage('jsonc', json);
hljs.registerLanguage('ts',    typescript);
hljs.registerLanguage('toml',  ini);
hljs.registerLanguage('http',  plaintext);
hljs.registerLanguage('text',  plaintext);

const NAV: { section: string; items: { slug: string; title: string }[] }[] = [
  { section: 'Get started', items: [
    { slug: 'README',      title: 'Overview' },
    { slug: 'quickstart',  title: 'Quickstart' },
    { slug: 'auth',        title: 'Authentication' },
  ]},
  { section: 'Compute units', items: [
    { slug: 'sandboxes',   title: 'Lifecycle' },
    { slug: 'exec-files',  title: 'Exec & files' },
    { slug: 'virtio-fs',   title: 'virtio-fs share' },
    { slug: 'networking',  title: 'Networking' },
    { slug: 'persistence', title: 'Persistence' },
    { slug: 'git',         title: 'Git ops' },
  ]},
  { section: 'Build & integrate', items: [
    { slug: 'templates',   title: 'Templates' },
    { slug: 'webhooks',    title: 'Webhooks' },
    { slug: 'agents',      title: 'AI agents' },
    { slug: 'sdks',        title: 'SDKs & CLI' },
  ]},
];

const ALL_SLUGS = NAV.flatMap(g => g.items.map(i => i.slug));

marked.setOptions({ gfm: true, breaks: false });

const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/--+/g, '-');

// Post-render DOM walk: add anchor ids to h1/h2/h3 and rewrite local markdown
// links so in-doc navigation stays in the SPA. Done at render-time instead of
// hooking the marked v13 token-based renderer API.
function postProcessHtml(html: string): { html: string; toc: { id: string; text: string; level: number }[] } {
  if (typeof document === 'undefined') return { html, toc: [] };
  const div = document.createElement('div');
  div.innerHTML = html;

  div.querySelectorAll<HTMLHeadingElement>('h1, h2, h3').forEach(el => {
    const id = slugify(el.textContent ?? '');
    el.id = id;
    const a = document.createElement('a');
    a.href = `#${id}`;
    a.className = 'heading-anchor';
    a.setAttribute('aria-hidden', 'true');
    a.textContent = '¶';
    el.appendChild(a);
  });

  div.querySelectorAll<HTMLAnchorElement>('a').forEach(a => {
    let href = a.getAttribute('href') || '';
    if (/^[a-z0-9_-]+\.md(#.+)?$/i.test(href)) {
      const [base, hash] = href.split('#');
      const slug = base.replace(/\.md$/i, '');
      if (ALL_SLUGS.includes(slug)) {
        href = '/docs#' + slug + (hash ? '/' + hash : '');
      }
    }
    if (/^\.\.\/(DEPLOY|SECURITY|README|BUILD|GAPS)\.md/i.test(href)) {
      href = 'https://github.com/kubet/platinum/blob/main/' + href.replace(/^\.\.\//, '');
    }
    if (/^LIMITATIONS\.md/i.test(href)) {
      href = 'https://github.com/kubet/platinum/blob/main/docs/' + href;
    }
    a.setAttribute('href', href);
    if (/^https?:\/\//i.test(href)) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });

  const toc = Array.from(div.querySelectorAll<HTMLElement>('h2, h3')).map(el => ({
    id: el.id,
    text: (el.textContent ?? '').replace(/¶$/, '').trim(),
    level: parseInt(el.tagName[1]),
  }));

  return { html: div.innerHTML, toc };
}

function parseHash(): { slug: string; heading: string } {
  if (typeof window === 'undefined') return { slug: 'quickstart', heading: '' };
  const raw = (window.location.hash || '#quickstart').slice(1);
  const [slug, ...rest] = raw.split('/');
  const valid = ALL_SLUGS.includes(slug) ? slug : 'quickstart';
  return { slug: valid, heading: rest.join('/') };
}

export default function DocsPage() {
  const [{ slug, heading }, setRoute] = useState<{ slug: string; heading: string }>(() => ({ slug: 'quickstart', heading: '' }));
  const [md, setMd]       = useState('');
  const [err, setErr]     = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Hydrate the route from window.location.hash on mount, then listen.
  useEffect(() => {
    setRoute(parseHash());
    const onHash = () => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setErr(null);
    const url = new URL(`/docs/${slug}.md`, window.location.origin).toString();
    fetch(url)
      .then(r => r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(t => { if (!cancelled) { setMd(t); setLoading(false); } })
      .catch(e => { if (!cancelled) { setErr(String(e.message || e)); setLoading(false); } });
    return () => { cancelled = true; };
  }, [slug]);

  const { html, toc } = useMemo(() => {
    if (!md) return { html: '', toc: [] as { id: string; text: string; level: number }[] };
    const rendered = marked.parse(md) as string;
    return postProcessHtml(rendered);
  }, [md]);

  // Scroll to deep-linked heading after render
  useEffect(() => {
    if (heading && html) {
      requestAnimationFrame(() => {
        const el = document.getElementById(heading);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } else if (html) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [html, heading]);

  // Syntax-highlight code blocks after render
  useEffect(() => {
    if (!html) return;
    requestAnimationFrame(() => {
      document.querySelectorAll<HTMLElement>('.prose pre code').forEach(b => {
        if (!b.dataset.highlighted) {
          try { hljs.highlightElement(b); } catch {}
          b.dataset.highlighted = 'yes';
        }
      });
    });
  }, [html]);

  return (
    <div className="docs-body min-h-screen">
      <div className="flex">
        <aside className="sidebar w-60 shrink-0 border-r border-zinc-900 min-h-screen sticky top-0">
          <div className="h-14 flex items-center px-5 border-b border-zinc-900">
            <a href="/" className="flex items-center gap-2 text-[13px]">
              <span className="bg-brand-500 block" style={{ width: 13, height: 13 }} />
              <span className="font-medium text-zinc-100">Platinum</span>
              <span className="text-zinc-600 text-[11px]">· docs</span>
            </a>
          </div>
          <nav className="p-3 overflow-y-auto max-h-[calc(100vh-3.5rem)]">
            {NAV.map(group => (
              <React.Fragment key={group.section}>
                <div className="nav-section">{group.section}</div>
                {group.items.map(item => (
                  <a key={item.slug} href={`#${item.slug}`}
                     className={'nav-link ' + (slug === item.slug ? 'active' : '')}>
                    {item.title}
                  </a>
                ))}
              </React.Fragment>
            ))}
            <div className="mt-6 pt-4 border-t border-zinc-900 px-2.5 text-[11px] text-zinc-600 space-y-1.5">
              <a href="/openapi.json" className="block hover:text-zinc-300">→ OpenAPI 3.1 spec</a>
              <a href="/llms.txt"     className="block hover:text-zinc-300">→ llms.txt</a>
              <a href="/dashboard"    className="block hover:text-zinc-300">→ Dashboard</a>
              <a href="https://github.com/kubet/platinum" target="_blank" rel="noopener" className="block hover:text-zinc-300">→ GitHub</a>
            </div>
          </nav>
        </aside>

        <main className="main flex-1 px-12 py-10 min-w-0">
          {loading
            ? <div className="flex items-center gap-2 text-zinc-500 text-sm"><div className="spinner" />loading…</div>
            : err
              ? <div className="text-red-400 text-sm">couldn&apos;t load <code>/docs/{slug}.md</code>: {err}</div>
              : <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />
          }
        </main>

        <aside className="toc w-52 shrink-0 sticky top-0 max-h-screen overflow-y-auto py-10 pr-6">
          {toc.length > 0 && (
            <>
              <div className="text-[10px] uppercase tracking-wider text-zinc-600 mb-3 font-medium">on this page</div>
              <ul className="space-y-1.5">
                {toc.map(t => (
                  <li key={t.id} style={{ paddingLeft: t.level === 3 ? '0.85rem' : 0 }}>
                    <a href={`#${slug}/${t.id}`} className="text-[12px] text-zinc-500 hover:text-brand-400 block leading-snug">{t.text}</a>
                  </li>
                ))}
              </ul>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
