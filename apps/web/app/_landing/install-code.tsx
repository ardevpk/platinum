'use client';

// Tabbed install snippet — CLI / SDK / MCP / Skill. Pure local state.

import { useState } from 'react';

type Tab = 'cli' | 'sdk' | 'mcp' | 'skill';

const SNIPPETS: Record<Tab, { code: React.ReactNode; lang: string }> = {
  cli: {
    code: (<><span className="pt-kw">npx</span> @platinum-dev/cli init</>),
    lang: 'shell',
  },
  sdk: {
    code: (
      <>
        <span className="pt-kw">import</span> {'{'} Platinum {'}'} <span className="pt-kw">from</span> <span style={{ color: 'var(--pt-400)' }}>{'"@platinum-dev/sdk"'}</span>;{'\n'}
        <span className="pt-kw">const</span> dn  = <span className="pt-kw">new</span> Platinum({'{'} token: <span className="pt-mute">process.env.</span>PT_TOKEN {'}'});{'\n'}
        <span className="pt-kw">const</span> sbx = <span className="pt-kw">await</span> dn.sandboxes.create({'{'} template: <span style={{ color: 'var(--pt-400)' }}>{'"pt-base"'}</span> {'}'});
      </>
    ),
    lang: 'typescript',
  },
  mcp: {
    code: (
      <>
        {'{'}{'\n'}
        {'  '}<span style={{ color: 'var(--pt-400)' }}>{'"mcpServers"'}</span>: {'{'}{'\n'}
        {'    '}<span style={{ color: 'var(--pt-400)' }}>{'"platinum"'}</span>: {'{'}{'\n'}
        {'      '}<span style={{ color: 'var(--pt-400)' }}>{'"command"'}</span>: <span style={{ color: 'var(--pt-400)' }}>{'"npx"'}</span>,{'\n'}
        {'      '}<span style={{ color: 'var(--pt-400)' }}>{'"args"'}</span>: [<span style={{ color: 'var(--pt-400)' }}>{'"@platinum-dev/mcp"'}</span>]{'\n'}
        {'    '}{'}'}{'\n'}
        {'  '}{'}'}{'\n'}
        {'}'}
      </>
    ),
    lang: 'json',
  },
  skill: {
    code: (<><span className="pt-kw">npx</span> skills add @platinum/skill</>),
    lang: 'shell',
  },
};

const tabs: { id: Tab; label: string }[] = [
  { id: 'cli',   label: 'CLI'   },
  { id: 'sdk',   label: 'SDK'   },
  { id: 'mcp',   label: 'MCP'   },
  { id: 'skill', label: 'SKILL' },
];

export default function InstallCode() {
  const [active, setActive] = useState<Tab>('cli');
  const snippet = SNIPPETS[active];

  return (
    <div>
      <div className="flex" style={{ borderBottom: '1px solid var(--pt-800)' }}>
        {tabs.map(t => (
          <button
            key={t.id}
            onClick={() => setActive(t.id)}
            className="px-4 py-2 text-[11px] tracking-[0.16em] uppercase transition-colors"
            style={{
              color: active === t.id ? 'var(--pt-100)' : 'var(--pt-500)',
              borderBottom: active === t.id ? '1px solid var(--pt-100)' : '1px solid transparent',
              marginBottom: '-1px',
              cursor: 'pointer',
            }}
          >
            {t.label}
          </button>
        ))}
        <div className="flex-1" />
        <div
          className="px-4 py-2 text-[10px] uppercase tracking-[0.16em]"
          style={{ color: 'var(--pt-700)' }}
        >
          {snippet.lang}
        </div>
      </div>
      <pre className="pt-code" style={{ borderTop: 0 }}>
        <code>{snippet.code}</code>
      </pre>
    </div>
  );
}
