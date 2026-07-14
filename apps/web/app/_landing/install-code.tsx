'use client';

// Tabbed install snippet — CLI / TypeScript / Python / MCP / Skill. Pure local state.

import { useState } from 'react';

type Tab = 'cli' | 'ts' | 'py' | 'mcp' | 'skill';

const STR = { color: 'var(--pt-400)' };

const SNIPPETS: Record<Tab, { code: React.ReactNode; lang: string }> = {
  cli: {
    code: (<><span className="pt-kw">npx</span> @platinum-dev/cli init</>),
    lang: 'shell',
  },
  ts: {
    code: (
      <>
        <span className="pt-mute">{'// npm i @platinum-dev/sdk'}</span>{'\n'}
        <span className="pt-kw">import</span> {'{'} Platinum {'}'} <span className="pt-kw">from</span> <span style={STR}>{'"@platinum-dev/sdk"'}</span>;{'\n'}
        <span className="pt-kw">const</span> dn  = <span className="pt-kw">new</span> Platinum({'{'} token: <span className="pt-mute">process.env.</span>PT_TOKEN {'}'});{'\n'}
        <span className="pt-kw">const</span> sbx = <span className="pt-kw">await</span> dn.sandboxes.create({'{'} template: <span style={STR}>{'"pt-base"'}</span> {'}'});
      </>
    ),
    lang: 'typescript',
  },
  py: {
    code: (
      <>
        <span className="pt-mute"># pip install platinum-sdk</span>{'\n'}
        <span className="pt-kw">from</span> platinum <span className="pt-kw">import</span> Platinum{'\n'}
        dn  = Platinum()  <span className="pt-mute"># PT_TOKEN / PT_API_URL from env</span>{'\n'}
        sbx = dn.sandboxes.create(template=<span style={STR}>{'"pt-base"'}</span>, wait_for_running=<span className="pt-kw">True</span>)
      </>
    ),
    lang: 'python',
  },
  mcp: {
    code: (
      <>
        {'{'}{'\n'}
        {'  '}<span style={STR}>{'"mcpServers"'}</span>: {'{'}{'\n'}
        {'    '}<span style={STR}>{'"platinum"'}</span>: {'{'}{'\n'}
        {'      '}<span style={STR}>{'"command"'}</span>: <span style={STR}>{'"npx"'}</span>,{'\n'}
        {'      '}<span style={STR}>{'"args"'}</span>: [<span style={STR}>{'"@platinum-dev/mcp"'}</span>]{'\n'}
        {'    '}{'}'}{'\n'}
        {'  '}{'}'}{'\n'}
        {'}'}
      </>
    ),
    lang: 'json',
  },
  skill: {
    code: (
      <>
        <span className="pt-kw">mkdir</span> -p .claude/skills/platinum{'\n'}
        <span className="pt-kw">cp</span> skills/platinum/SKILL.md .claude/skills/platinum/
      </>
    ),
    lang: 'shell',
  },
};

const tabs: { id: Tab; label: string }[] = [
  { id: 'cli',   label: 'CLI'        },
  { id: 'ts',    label: 'TypeScript' },
  { id: 'py',    label: 'Python'     },
  { id: 'mcp',   label: 'MCP'        },
  { id: 'skill', label: 'Skill'      },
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
