'use client';

// The log's own full-width chrome: announcement bar, a sticky header with
// the Products menu (one column per product, its light, a few entries) and
// the footer. Kept local to the log so it stands on its own while the
// homepage concept evolves; links point back into /brand/site.

import { useEffect, useRef, useState } from 'react';
import { Wordmark } from '../../_kit/mark';

const HOME = '/brand/site';

export const LIGHTS = { Sandboxes: '#8b7bff', Volumes: '#3d6bff', Inference: '#4dff9a' } as const;

const MENU = [
  {
    id: 'sandboxes', name: 'Sandboxes', ix: '01', light: LIGHTS.Sandboxes, line: 'MicroVMs for agents that boot in 400 ms.',
    items: [
      { label: 'Boot in 400 ms', note: 'A Cloud Hypervisor microVM, its own kernel', href: '/brand/site/blog/cold-start' },
      { label: 'Snapshot & fork', note: 'One state into many agents', href: '/brand/site/blog/snapshot-fork' },
      { label: 'Egress & secrets', note: 'Allowlists; secrets bound to one sandbox', href: '/brand/site/blog/egress-secrets' },
    ],
  },
  {
    id: 'volumes', name: 'Volumes', ix: '02', light: LIGHTS.Volumes, line: 'One filesystem, mounted into any sandbox.',
    items: [
      { label: 'How volumes work', note: 'Always in sync, or commit and pull', href: '/brand/site/blog/volumes' },
      { label: 'Files without a sandbox', note: 'Read and write straight from the API', href: '/brand/site/blog/volumes#files' },
      { label: 'History and forks', note: 'Tag, restore, fork any commit', href: '/brand/site/blog/volumes#history' },
    ],
  },
  {
    id: 'inference', name: 'Inference', ix: '03', light: LIGHTS.Inference, line: 'Models from China, with zero data retention.',
    items: [
      { label: 'DeepSeek V4.1 Flash', note: '1M context · $0.30 / $1.20 per 1M', href: '/brand/site/blog/inference-zero-retention#models' },
      { label: 'GLM 5.3 Flash', note: '1M context · $0.15 / $0.50 per 1M', href: '/brand/site/blog/inference-zero-retention#models' },
      { label: 'Zero data retention', note: 'Never stored, never trained on', href: '/brand/site/blog/inference-zero-retention#retention' },
    ],
  },
];

export function Header() {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const down = (e: PointerEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', down);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('pointerdown', down); };
  }, [open]);

  return (
    <>
      <a href={`${HOME}#inference`} className="lg-annc">Platinum Inference: DeepSeek and GLM through one OpenAI-compatible API, zero data retention <span>↗</span></a>
      <div ref={wrap} className="lg-head" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}>
        <div className="lg-wrap lg-bar">
          <a href={HOME} className="lg-mark" aria-label="Platinum home"><Wordmark size={12} /></a>
          <button type="button" className="lg-prod" aria-expanded={open} aria-controls="lg-menu" onClick={() => setOpen((o) => !o)}>
            Products <span aria-hidden>{open ? '−' : '+'}</span>
          </button>
          <nav className="lg-tabs" aria-label="Products">
            {MENU.map((p) => (
              <a key={p.id} href={`${HOME}#${p.id}`} className="lg-tab" style={{ ['--light' as string]: p.light }}>
                <span>{p.name}</span><span className="ix">{p.ix}</span>
              </a>
            ))}
          </nav>
          <span className="lg-sp" />
          <nav className="lg-links">
            <a href={`${HOME}#pricing`}>Pricing</a>
            <a href="/brand/site/blog" data-on="1">Log</a>
            <a href="/docs">Docs</a>
          </nav>
          <a href="/dashboard" className="lg-cta">Start building <span aria-hidden>›</span></a>
        </div>
        <div id="lg-menu" className="lg-menu" hidden={!open}>
          <div className="lg-wrap lg-menu-grid" style={{ padding: 0 }}>
            {MENU.map((p) => (
              <div key={p.id} className="lg-col" style={{ ['--light' as string]: p.light }}>
                <a href={`${HOME}#${p.id}`} className="lg-col-head">
                  <span className="sq" />
                  <span><span className="nm">{p.name}</span><span className="ln">{p.line}</span></span>
                </a>
                <ul>
                  {p.items.map((it) => (
                    <li key={it.label}><a href={it.href}><span className="lb">{it.label}</span><span className="nt">{it.note}</span></a></li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <div className="lg-wrap" style={{ display: 'flex', gap: 6, padding: '14px 16px', borderTop: '1px solid var(--hair)' }}>
            <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
            <a href="/docs" className="btn btn-ghost">Docs</a>
          </div>
        </div>
      </div>
    </>
  );
}

export function Footer() {
  return (
    <footer className="lg-footer">
      <div className="lg-wrap in">
        <span style={{ color: 'var(--paper)' }}><Wordmark size={11} /></span>
        <nav className="ln">
          <a href={`${HOME}#sandboxes`}>Sandboxes</a>
          <a href={`${HOME}#volumes`}>Volumes</a>
          <a href={`${HOME}#inference`}>Inference</a>
          <a href={`${HOME}#pricing`}>Pricing</a>
          <a href="/docs">Docs</a>
          <a href="/brand">Brand</a>
        </nav>
        <span className="lg-date">© 2026 Kortix · Platinum</span>
      </div>
    </footer>
  );
}
