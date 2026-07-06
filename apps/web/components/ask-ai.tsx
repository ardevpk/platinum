'use client';

// Ask-AI: a floating dialog that answers questions from the docs corpus.
// Talks to /api/chat (retrieval + a local Ollama by default — free, no keys).
// Reads a plain text stream with a raw fetch reader, so it's independent of any
// SDK's client wire format.
import { useState, useRef, useEffect, useCallback } from 'react';

type Msg = { role: 'user' | 'assistant'; content: string };

const SUGGESTIONS = [
  'How do I create a sandbox and run code?',
  'What are the file size limits?',
  'How does pause and resume work?',
];

export function AskAI() {
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // null = still checking, false = backend not usable (hide everything),
  // true = the docs AI is reachable so it's worth showing the button.
  const [available, setAvailable] = useState<boolean | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Ask the backend whether it can actually answer before we advertise it. A
  // misconfigured or offline brain means we render nothing at all — no dead
  // button to click.
  useEffect(() => {
    let live = true;
    fetch('/api/chat', { method: 'GET' })
      .then((r) => r.json())
      .then((j) => live && setAvailable(!!j?.ok))
      .catch(() => live && setAvailable(false));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [msgs, busy]);

  useEffect(() => {
    if (!available) return; // no shortcut when there's nothing to open
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        setOpen((v) => !v);
      }
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [available]);

  const send = useCallback(
    async (text: string) => {
      if (!text.trim() || busy) return;
      setErr(null);
      const next: Msg[] = [...msgs, { role: 'user', content: text }];
      setMsgs([...next, { role: 'assistant', content: '' }]);
      setInput('');
      setBusy(true);
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: next }),
        });
        if (!res.ok || !res.body) {
          const j = await res.json().catch(() => null);
          throw new Error(j?.detail ?? `Backend error (${res.status})`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let acc = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          acc += dec.decode(value, { stream: true });
          setMsgs((m) => {
            const copy = m.slice();
            copy[copy.length - 1] = { role: 'assistant', content: acc };
            return copy;
          });
        }
      } catch (e: any) {
        setErr(e.message ?? 'Something went wrong');
        setMsgs((m) => m.slice(0, -1)); // drop the empty assistant bubble
      } finally {
        setBusy(false);
      }
    },
    [msgs, busy],
  );

  // Still probing, or the backend isn't usable → show nothing at all.
  if (!available) return null;

  return (
    <>
      <button type="button" className="pt-ai-fab" onClick={() => setOpen(true)} aria-label="Ask AI">
        <span className="pt-ai-fab-dot" aria-hidden /> Ask AI
      </button>

      {open && (
        <div className="pt-ai-overlay" onClick={() => setOpen(false)}>
          <div className="pt-ai-panel" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Ask AI">
            <header className="pt-ai-head">
              <span className="pt-ai-title">
                <span className="pt-ai-fab-dot" aria-hidden /> Ask the docs
              </span>
              <button type="button" className="pt-ai-x" onClick={() => setOpen(false)} aria-label="Close">
                ✕
              </button>
            </header>

            <div className="pt-ai-body" ref={scrollRef}>
              {msgs.length === 0 && (
                <div className="pt-ai-empty">
                  <p>Ask anything about the Platinum API. Answers are grounded in these docs.</p>
                  <div className="pt-ai-sugg">
                    {SUGGESTIONS.map((s) => (
                      <button key={s} type="button" onClick={() => send(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {msgs.map((m, i) => (
                <div key={i} className={`pt-ai-msg pt-ai-${m.role}`}>
                  {m.content || (busy && i === msgs.length - 1 ? <span className="pt-ai-cursor" /> : null)}
                </div>
              ))}
              {err && <div className="pt-ai-err">{err}</div>}
            </div>

            <form
              className="pt-ai-input"
              onSubmit={(e) => {
                e.preventDefault();
                send(input);
              }}
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask a question…"
                autoFocus
                disabled={busy}
              />
              <button type="submit" disabled={busy || !input.trim()}>
                {busy ? '…' : 'Send'}
              </button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
