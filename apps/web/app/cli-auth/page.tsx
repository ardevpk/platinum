'use client';

// CLI login handshake. `pt login` opens this page with a localhost `callback`
// and a `state` nonce; when the (cookie-authenticated) user authorizes, we mint
// a scoped key via the existing POST /v1/auth/api-keys and redirect the token
// back to the CLI's local server. Security: we ONLY ever post a token to a
// loopback callback — never an arbitrary URL — and echo the state nonce back.
import { useEffect, useState } from 'react';

type Phase = 'loading' | 'need-login' | 'ready' | 'authorizing' | 'done' | 'error';

function isLoopback(cb: string): boolean {
  try {
    const u = new URL(cb);
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
  } catch { return false; }
}

export default function CliAuth() {
  const [phase, setPhase] = useState<Phase>('loading');
  const [err, setErr] = useState('');
  const [me, setMe] = useState<any>(null);
  const [params, setParams] = useState<{ callback: string; state: string; name: string } | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const callback = q.get('callback') || '';
    const state = q.get('state') || '';
    const name = (q.get('name') || 'cli').slice(0, 60);
    if (!callback || !isLoopback(callback)) {
      setErr('This link is missing a valid local callback, so no token will be issued. Re-run `pt login`.');
      setPhase('error');
      return;
    }
    setParams({ callback, state, name });
    fetch('/v1/auth/me', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((m) => { setMe(m); setPhase('ready'); })
      .catch(() => setPhase('need-login'));
  }, []);

  const authorize = async () => {
    if (!params) return;
    setPhase('authorizing');
    setErr('');
    try {
      const r = await fetch('/v1/auth/api-keys', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: `CLI · ${params.name}`.slice(0, 120), scopes: ['*'] }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      const { token } = await r.json();
      const url = new URL(params.callback);
      url.searchParams.set('token', token);
      url.searchParams.set('state', params.state);
      setPhase('done');
      window.location.href = url.toString();   // hand the token to the CLI's local server
    } catch (e: any) {
      setErr(String(e?.message || e));
      setPhase('error');
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-6 grid-bg">
      <div className="frame bg-zinc-950/60 max-w-md w-full p-8">
        <div className="flex items-center gap-2 mb-6">
          <span className="logo-mark" style={{ width: 16, height: 16 }} />
          <span className="text-zinc-100 tracking-wide">Platinum CLI</span>
        </div>

        {phase === 'loading' && <p className="text-zinc-500 text-[13px]">Checking your session…</p>}

        {phase === 'need-login' && (
          <>
            <h1 className="text-zinc-100 text-[16px] mb-2">Sign in to continue</h1>
            <p className="text-zinc-500 text-[13px] mb-5">Log in to Platinum, then run <code className="text-zinc-300">pt login</code> again to authorize the CLI.</p>
            <a href="/dashboard" className="btn-primary inline-flex">Go to sign in →</a>
          </>
        )}

        {(phase === 'ready' || phase === 'authorizing') && params && (
          <>
            <h1 className="text-zinc-100 text-[16px] mb-2">Authorize the CLI</h1>
            <p className="text-zinc-500 text-[13px] mb-1">Grant <code className="text-zinc-300">pt</code> on <span className="text-zinc-300">{params.name}</span> access to your account.</p>
            <p className="text-zinc-600 text-[12px] mb-5">Creates a full-access API key named <span className="text-zinc-400">CLI · {params.name}</span>. Revoke it anytime under API Keys.</p>
            <div className="frame p-3 mb-5 bg-black text-[12px] text-zinc-400 space-y-0.5">
              <div>account <span className="text-zinc-200">{me?.user?.email ?? me?.userId ?? '—'}</span></div>
              <div>org <span className="text-zinc-200">{me?.activeOrg?.name ?? me?.orgId ?? '—'}</span></div>
            </div>
            <div className="flex gap-2">
              <button onClick={authorize} disabled={phase === 'authorizing'} className="btn-primary">
                {phase === 'authorizing' ? 'Authorizing…' : 'Authorize'}
              </button>
              <a href="/dashboard" className="btn-secondary inline-flex items-center">Cancel</a>
            </div>
          </>
        )}

        {phase === 'done' && (
          <>
            <h1 className="text-emerald-400 text-[16px] mb-2">✓ Authorized</h1>
            <p className="text-zinc-500 text-[13px]">The CLI is signed in. You can close this window and return to your terminal.</p>
          </>
        )}

        {phase === 'error' && (
          <>
            <h1 className="text-red-400 text-[16px] mb-2">Something went wrong</h1>
            <p className="text-zinc-500 text-[13px]">{err}</p>
          </>
        )}
      </div>
    </main>
  );
}
