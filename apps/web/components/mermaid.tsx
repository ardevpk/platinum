'use client';

// Renders ```mermaid fences (converted to <Mermaid chart> by remarkMdxMermaid).
// mermaid is imported lazily so it never lands in the shared docs bundle, and
// re-renders on theme change so diagrams match the platinum light/dark finish.
import { useEffect, useId, useState } from 'react';
import { useTheme } from 'next-themes';

export function Mermaid({ chart }: { chart: string }) {
  const id = useId();
  const [svg, setSvg] = useState('');
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    let active = true;
    void (async () => {
      const { default: mermaid } = await import('mermaid');
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        fontFamily: 'inherit',
        theme: resolvedTheme === 'dark' ? 'dark' : 'neutral',
      });
      const rendered = await mermaid.render(
        id.replaceAll(':', ''),
        chart.replaceAll('\\n', '\n'),
      );
      if (active) setSvg(rendered.svg);
    })();
    return () => {
      active = false;
    };
  }, [chart, id, resolvedTheme]);

  return <div className="pt-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />;
}
