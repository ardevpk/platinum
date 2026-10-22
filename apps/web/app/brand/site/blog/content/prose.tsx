// The few building blocks the articles are written with: a section heading
// that the table of contents can track, a labelled code block, a callout and
// a figure frame. Plain components, no MDX.

export function H2({ id, children }: { id: string; children: React.ReactNode }) {
  return <h2 id={id} data-sec>{children}</h2>;
}

export function Code({ label, lang, children }: { label?: string; lang?: string; children: string }) {
  return (
    <pre>
      {(label || lang) && <span className="lbl"><span>{label}</span><span>{lang}</span></span>}
      <code>{children.replace(/^\n/, '').replace(/\n\s*$/, '')}</code>
    </pre>
  );
}

export function Call({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="call"><b>{title}</b>{children}</div>;
}

export function Fig({ caption, children }: { caption: string; children: React.ReactNode }) {
  return (
    <figure>
      <div className="figbox">{children}</div>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

/** Shared SVG text style for the hairline diagrams. */
export const T = { fill: '#a3a3ab', fontSize: 11, fontFamily: 'var(--font-plex-mono), monospace' } as const;
export const TB = { ...T, fill: '#f4f4f7' } as const;
