'use client';

import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from '@phosphor-icons/react';

export default function ProductCode({ html, text, label }: { html: string; text: string; label: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const code = useRef<HTMLPreElement>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  async function copy() {
    if (timer.current) clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text);
      setStatus('copied');
    } catch {
      const selection = window.getSelection();
      if (selection && code.current) {
        const range = document.createRange();
        range.selectNodeContents(code.current);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setStatus('failed');
    }
    timer.current = setTimeout(() => setStatus('idle'), 2200);
  }

  return (
    <div className="ps-code">
      <div className="ps-code-bar">
        <span>{label}</span>
        <button type="button" onClick={copy} className="ps-copy">
          {status === 'copied' ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
          <span>Copy</span>
        </button>
        <span aria-live="polite" className="sr-only">
          {status === 'copied' ? 'Code copied' : status === 'failed' ? 'Code selected. Copy it with your keyboard.' : ''}
        </span>
      </div>
      <pre className="pt-code" ref={code} tabIndex={0} aria-label={label}>
        <code dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}
