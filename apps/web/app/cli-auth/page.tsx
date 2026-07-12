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

  const account = me?.user?.email ?? me?.userId ?? '—';
  const org = me?.activeOrg?.name ?? me?.orgId ?? '—';

  return (
    <main className="min-h-screen flex items-center justify-center p-6" style={{ background: '#0a0a0b' }}>
      <div className="frame w-full max-w-[400px]" style={{ background: '#0c0c0e' }}>
        <div className="flex items-center gap-2.5 px-6 py-5" style={{ borderBottom: '1px solid #1b1b1e' }}>
          <span className="logo-mark" style={{ width: 14, height: 14 }} />
          <span className="text-[13.5px] tracking-tight" style={{ color: '#e8e8ec' }}>Platinum CLI</span>
        </div>

        <div className="px-6 py-6">
          {phase === 'loading' && (
            <p className="text-[13px]" style={{ color: '#86868d' }}>Checking your session…</p>
          )}

          {phase === 'need-login' && (
            <>
              <h1 className="text-[15px] mb-2" style={{ color: '#e8e8ec' }}>Sign in to continue</h1>
              <p className="text-[13px] mb-5 leading-relaxed" style={{ color: '#86868d' }}>
                Log in to Platinum, then run <code style={{ color: '#c8c8ce' }}>pt login</code> again to authorize the CLI.
              </p>
              <a href="/dashboard" className="btn-primary">Sign in →</a>
            </>
          )}

          {(phase === 'ready' || phase === 'authorizing') && params && (
            <>
              <h1 className="text-[15px] mb-1.5" style={{ color: '#e8e8ec' }}>Authorize this device</h1>
              <p className="text-[13px] mb-4 leading-relaxed" style={{ color: '#86868d' }}>
                Grant <code style={{ color: '#c8c8ce' }}>pt</code> on <span style={{ color: '#c8c8ce' }}>{params.name}</span> access to your account.
              </p>

              <div className="text-[12px] mb-4" style={{ border: '1px solid #1b1b1e' }}>
                <div className="flex justify-between px-3 py-2" style={{ borderBottom: '1px solid #1b1b1e' }}>
                  <span style={{ color: '#5e5e64' }}>account</span>
                  <span style={{ color: '#c8c8ce' }}>{account}</span>
                </div>
                <div className="flex justify-between px-3 py-2">
                  <span style={{ color: '#5e5e64' }}>org</span>
                  <span style={{ color: '#c8c8ce' }}>{org}</span>
                </div>
              </div>

              <p className="text-[11.5px] mb-5 leading-relaxed" style={{ color: '#5e5e64' }}>
                Creates a full-access API key · revoke it anytime under Dashboard → API&nbsp;Keys.
              </p>

              <div className="flex gap-2.5">
                <button onClick={authorize} disabled={phase === 'authorizing'} className="btn-primary">
                  {phase === 'authorizing' ? 'Authorizing…' : 'Authorize'}
                </button>
                <a href="/dashboard" className="btn-secondary">Cancel</a>
              </div>
            </>
          )}

          {phase === 'done' && (
            <>
              <h1 className="text-[15px] mb-1.5" style={{ color: '#34d399' }}>Authorized</h1>
              <p className="text-[13px] leading-relaxed" style={{ color: '#86868d' }}>
                The CLI is signed in. You can close this window and return to your terminal.
              </p>
            </>
          )}

          {phase === 'error' && (
            <>
              <h1 className="text-[15px] mb-2" style={{ color: '#c8c8ce' }}>Something went wrong</h1>
              <p className="text-[13px] break-words" style={{ color: '#86868d' }}>{err}</p>
            </>
          )}
        </div>

        {phase !== 'done' && (
          <div className="px-6 py-3" style={{ borderTop: '1px solid #1b1b1e' }}>
            <p className="text-[11px]" style={{ color: '#5e5e64' }}>
              No browser? <code style={{ color: '#86868d' }}>pt login --token pt_live_…</code>
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
