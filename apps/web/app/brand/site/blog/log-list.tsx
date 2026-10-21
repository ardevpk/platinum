'use client';

// The log, filterable by product. A sticky bar in the live tab style, the
// newest entry as a wide viewfinder, then one row per entry.

import { useState } from 'react';
import Viewfinder from '../_parts/viewfinder';
import { POSTS, TAGS, type Tag } from '../_parts/posts';

export default function LogList() {
  const [tag, setTag] = useState<Tag | 'All'>('All');
  const list = tag === 'All' ? POSTS : POSTS.filter((p) => p.tag === tag);
  const [first, ...rest] = list;
  const count = (t: Tag) => POSTS.filter((p) => p.tag === t).length;

  return (
    <>
      <nav className="pt-filter" aria-label="Filter the log">
        {(['All', ...TAGS] as const).map((t) => (
          <button key={t} data-on={tag === t ? '1' : '0'} onClick={() => setTag(t)}>
            {t}<span className="n">{t === 'All' ? POSTS.length : count(t)}</span>
          </button>
        ))}
        <span className="sp" />
        <a className="cta" href="/brand/site">Home</a>
      </nav>
      <div className="px-6 sm:px-10 lg:px-14 py-14">
        <div className="pt-band"><span className="pt-label">Log</span><span className="pt-concept">Concept · not live</span></div>
        <h1 className="pt-hero-h1" style={{ color: 'var(--pt-100)', marginBottom: 14 }}>Notes from running a sandbox cloud.</h1>
        <p className="pt-lede">What we changed, why, and what it measured. Every entry below is a real change to Platinum; the write-ups are on their way.</p>

        {first && (
          <a id={first.slug} href={`#${first.slug}`} className="pt-feature">
            <Viewfinder g={first.g} seed={first.seed} accent={first.accent} tag={<>{first.tag} · <b>latest</b></>} label={first.from} />
            <div className="pt-feature-b">
              <div style={{ minWidth: 0 }}>
                <div className="pt-label" style={{ color: 'var(--pt-violet)' }}>{first.tag}</div>
                <div className="title">{first.title}</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div className="doto">{first.day} {first.month}</div>
              </div>
            </div>
          </a>
        )}

        <div className="pt-log">
          {rest.map((p) => (
            <a key={p.slug} id={p.slug} href={`#${p.slug}`} className="pt-entry">
              <div className="date"><span className="doto">{p.day}</span><span>{p.month} 2026</span></div>
              <div style={{ minWidth: 0 }}>
                <div className="tag">{p.tag}</div>
                <div className="title">{p.title}</div>
                <div className="src">{p.from.startsWith('#') ? `PR ${p.from}` : p.from}</div>
              </div>
              <Viewfinder g={p.g} seed={p.seed} accent={p.accent} animate={false} label={p.tag} />
            </a>
          ))}
        </div>
        {list.length === 0 && <p className="pt-lede" style={{ marginTop: 24 }}>Nothing logged here yet.</p>}
      </div>
    </>
  );
}
