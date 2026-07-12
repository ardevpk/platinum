'use client';

// CLI login handshake. `pt login` opens this page with a localhost `callback`
// and a `state` nonce; when the (cookie-authenticated) user authorizes, we mint
// a scoped key via the existing POST /v1/auth/api-keys and redirect the token
// back to the CLI's local server. Security: we ONLY ever post a token to a
// loopback callback — never an arbitrary URL — and echo the state nonce back.
import { useEffect, useState } from 'react';
import '../_landing/landing.css';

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
    <div className="landing-root">
      <main className="relative min-h-screen overflow-hidden flex items-center justify-center p-6"
        style={{ background: 'var(--pt-950)' }}>
        {/* ambient texture — subtle vignette + micro-grain, same as the landing */}
        <div className="pt-vignette absolute inset-0" aria-hidden />
        <div className="pt-grain absolute inset-0" aria-hidden />

        <div className="pt-frame pt-corners relative w-full max-w-[420px]"
          style={{ background: 'var(--pt-900)' }}>
          <span className="pt-tick-bl" aria-hidden />
          <span className="pt-tick-br" aria-hidden />

          {/* header — Pt element badge + wordmark */}
          <div className="pt-frame-b flex items-center gap-3.5 px-7 pt-7 pb-5">
            <span className="pt-element">
              <span className="pt-element-num">78</span>
              <span className="pt-element-sym">Pt</span>
              <span className="pt-element-mass">195.08</span>
            </span>
            <div className="leading-tight">
              <div className="pt-metal text-[15px] font-semibold" style={{ letterSpacing: '-0.01em' }}>
                Platinum&nbsp;CLI
              </div>
              <div className="pt-label mt-1.5">Device authorization</div>
            </div>
          </div>

          <div className="px-7 py-7">
            {phase === 'loading' && (
              <div className="flex items-center gap-2.5" style={{ color: 'var(--pt-500)' }}>
                <Spinner /> <span className="text-[13px]">Verifying your session…</span>
              </div>
            )}

            {phase === 'need-login' && (
              <>
                <h1 className="text-[16px] mb-2" style={{ color: 'var(--pt-100)' }}>Sign in to continue</h1>
                <p className="text-[13px] mb-6" style={{ color: 'var(--pt-400)' }}>
                  Log in to Platinum, then run{' '}
                  <code className="px-1 py-0.5" style={{ background: 'var(--pt-850)', color: 'var(--pt-200)' }}>pt&nbsp;login</code>{' '}
                  again to finish authorizing the CLI.
                </p>
                <a href="/dashboard" className="pt-btn-primary">Sign in →</a>
              </>
            )}

            {(phase === 'ready' || phase === 'authorizing') && params && (
              <>
                <h1 className="text-[16px] mb-1.5" style={{ color: 'var(--pt-100)' }}>Authorize this device</h1>
                <p className="text-[13px] mb-5" style={{ color: 'var(--pt-400)' }}>
                  Grant{' '}
                  <code className="px-1 py-0.5" style={{ background: 'var(--pt-850)', color: 'var(--pt-200)' }}>pt</code>{' '}
                  on this machine access to your Platinum account.
                </p>

                {/* device + account, in a machined mono panel */}
                <div className="pt-frame mb-5" style={{ background: 'var(--pt-950)' }}>
                  <Row label="device">
                    <span className="inline-flex items-center gap-1.5">
                      <TermGlyph /> {params.name}
                    </span>
                  </Row>
                  <div className="pt-frame-t" />
                  <Row label="account">{account}</Row>
                  <div className="pt-frame-t" />
                  <Row label="org">{org}</Row>
                </div>

                <p className="text-[11.5px] mb-6 leading-relaxed" style={{ color: 'var(--pt-600)' }}>
                  Creates a full-access API key named{' '}
                  <span style={{ color: 'var(--pt-400)' }}>CLI&nbsp;·&nbsp;{params.name}</span>. You can revoke it
                  anytime under <span style={{ color: 'var(--pt-400)' }}>Dashboard → API&nbsp;Keys</span>.
                </p>

                <div className="flex gap-2.5">
                  <button onClick={authorize} disabled={phase === 'authorizing'} className="pt-btn-primary"
                    style={phase === 'authorizing' ? { opacity: 0.6, cursor: 'default' } : undefined}>
                    {phase === 'authorizing' ? (<><Spinner dark /> Authorizing…</>) : 'Authorize'}
                  </button>
                  <a href="/dashboard" className="pt-btn-secondary">Cancel</a>
                </div>
              </>
            )}

            {phase === 'done' && (
              <div className="flex items-start gap-3">
                <Check />
                <div>
                  <h1 className="pt-metal text-[16px] mb-1.5" style={{ letterSpacing: '-0.01em' }}>Authorized</h1>
                  <p className="text-[13px]" style={{ color: 'var(--pt-400)' }}>
                    The CLI is signed in. You can close this window and return to your terminal.
                  </p>
                </div>
              </div>
            )}

            {phase === 'error' && (
              <>
                <h1 className="text-[16px] mb-2" style={{ color: 'var(--pt-300)' }}>Something went wrong</h1>
                <p className="text-[13px] break-words" style={{ color: 'var(--pt-500)' }}>{err}</p>
              </>
            )}
          </div>

          {/* footer — the other login option, for headless / no-browser */}
          {phase !== 'done' && (
            <div className="pt-frame-t px-7 py-3.5">
              <p className="text-[11px]" style={{ color: 'var(--pt-600)' }}>
                No browser? Paste a key with{' '}
                <code style={{ color: 'var(--pt-400)' }}>pt login --token pt_live_…</code>
              </p>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-3.5 py-2.5 text-[12px]">
      <span className="pt-label" style={{ letterSpacing: '0.18em' }}>{label}</span>
      <span className="font-mono" style={{ color: 'var(--pt-200)' }}>{children}</span>
    </div>
  );
}

function Spinner({ dark }: { dark?: boolean }) {
  return (
    <span
      aria-hidden
      style={{
        width: 12, height: 12, display: 'inline-block',
        border: `1.5px solid ${dark ? 'rgba(10,10,12,.3)' : 'var(--pt-700)'}`,
        borderTopColor: dark ? 'var(--pt-950)' : 'var(--pt-200)',
        borderRadius: '50%', animation: 'pt-spin .7s linear infinite',
      }}
    />
  );
}

function TermGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden style={{ opacity: 0.6 }}>
      <path d="M4 6l5 6-5 6M12 18h8" stroke="var(--pt-400)" strokeWidth="1.6" strokeLinecap="square" />
    </svg>
  );
}

function Check() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden style={{ flexShrink: 0, marginTop: 1 }}>
      <path d="M20 6L9 17l-5-5" stroke="#d8d8de" strokeWidth="2" strokeLinecap="square" />
    </svg>
  );
}
