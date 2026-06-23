'use client';

// Organization tab — the typed, JSX home for everything org-scoped: the active
// org header + switcher, your access level, members/roles, invites, and quota
// cards. Deliberately a standalone strict-TS component (the surrounding
// dashboard/page.tsx is the legacy @ts-nocheck createElement port); it reuses
// the shared design-system CSS classes (frame / btn-* / input / modal-*) rather
// than the untyped JS primitives, and receives api/me/toast/confirm as props so
// it stays decoupled from that file.

import React, { useCallback, useEffect, useState } from 'react';

// ── shared shapes (mirror what page.tsx already provides) ──────────────────
export type OrgApi = {
  get: (path: string, opts?: unknown) => Promise<any>;
  post: (path: string, body?: unknown) => Promise<any>;
  patch: (path: string, body?: unknown) => Promise<any>;
  put: (path: string, raw?: unknown) => Promise<any>;
  del: (path: string) => Promise<any>;
};

export type OrgSummary = {
  id: string;
  name: string;
  slug?: string;
  role: 'owner' | 'admin' | 'member' | string;
  personal?: boolean;
};

export type OrgMe = {
  user?: { id: string; email: string; name?: string | null } | null;
  orgRole?: 'owner' | 'admin' | 'member';
  activeOrgId?: string;
  orgs?: OrgSummary[];
} | null;

export type OrgToast = {
  info: (msg: string, ttl?: number) => void;
  success: (msg: string, ttl?: number) => void;
  error: (msg: string, ttl?: number) => void;
};

export type OrganizationTabProps = {
  api: OrgApi;
  me: OrgMe;
  toast: OrgToast;
  authedAt?: number;
  onAuthedAtBump?: () => void;
};

// ── small presentational helpers ───────────────────────────────────────────
function Card({ label, right, children }: {
  label?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="frame p-4 mb-4 bg-zinc-950/40">
      {(label || right) && (
        <div className="flex items-center justify-between mb-3">
          {label && <div className="text-[11px] uppercase tracking-wider text-zinc-500">{label}</div>}
          {right}
        </div>
      )}
      {children}
    </div>
  );
}

// A small framed chip — neutral by default, accent for the caller's own role.
function Chip({ children, accent = false }: { children: React.ReactNode; accent?: boolean }) {
  return (
    <span className={
      'frame px-2 py-0.5 text-[10px] uppercase tracking-wider ' +
      (accent ? 'text-brand-400 border-brand-700' : 'text-zinc-300')
    }>
      {children}
    </span>
  );
}

export function OrganizationTab({ api, me, toast, onAuthedAtBump }: OrganizationTabProps) {
  const orgs = me?.orgs ?? [];
  const activeOrg = orgs.find((o) => o.id === me?.activeOrgId) ?? null;
  const myRole = me?.orgRole ?? activeOrg?.role ?? 'member';

  const [newOrgName, setNewOrgName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [joinMsg, setJoinMsg] = useState('');

  const createOrg = useCallback(async () => {
    const name = newOrgName.trim();
    if (!name) return;
    try {
      const r = await api.post('/v1/auth/orgs', { name });
      setNewOrgName('');
      if (r?.id) {
        try { await api.post('/v1/auth/orgs/switch', { orgId: r.id }); } catch { /* stays on current org */ }
        toast.success(`Switched to ${r.name}`);
        onAuthedAtBump?.();
      }
    } catch { /* useApi already toasted */ }
  }, [api, newOrgName, toast, onAuthedAtBump]);

  const joinOrg = useCallback(async () => {
    // Accept a raw code or a pasted share link (?invite=inv_…).
    const m = joinCode.match(/[?&]invite=([^&\s]+)/) || joinCode.match(/\b(inv_[A-Za-z0-9]+)\b/);
    const code = (m ? m[1] : joinCode).trim();
    if (!code) return;
    setJoinMsg('');
    try {
      const r = await api.post('/v1/auth/orgs/invites/accept', { code });
      setJoinMsg(`Joined ${r.orgName ?? r.orgId} as ${r.role}.`);
      setJoinCode('');
      onAuthedAtBump?.();
    } catch (e: any) {
      setJoinMsg('Failed: ' + String(e?.message || e));
    }
  }, [api, joinCode, onAuthedAtBump]);

  return (
    <>
      {/* Header — active org identity + your access */}
      <Card>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">Active organization</div>
            <div className="flex items-center gap-2">
              <span className="text-[18px] text-zinc-100 truncate">{activeOrg?.name ?? '—'}</span>
              {activeOrg?.personal && <span className="text-[10px] text-zinc-600 uppercase tracking-wider">personal</span>}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[10px] uppercase tracking-wider text-zinc-600">your access</span>
            <Chip accent>{myRole}</Chip>
          </div>
        </div>
      </Card>

      {/* Org list + create + join */}
      <Card label="Your organizations">
        <div className="space-y-1 mb-3">
          {orgs.map((o) => (
            <div key={o.id} className="flex items-center justify-between text-[13px] py-1">
              <div className="min-w-0">
                <span className="text-zinc-100 mr-2">{o.name}</span>
                {o.personal && <span className="text-[10px] text-zinc-600 uppercase mr-2">personal</span>}
                <span className="text-[11px] text-zinc-500">{o.role}</span>
              </div>
              {o.id === me?.activeOrgId
                ? <span className="text-[11px] text-brand-500 uppercase">active</span>
                : <span className="text-[11px] text-zinc-600">switch in header</span>}
            </div>
          ))}
        </div>
        <div className="flex gap-2 mb-2">
          <input
            value={newOrgName}
            onChange={(e) => setNewOrgName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') createOrg(); }}
            placeholder="New organization name"
            className="flex-1 input"
          />
          <button onClick={createOrg} disabled={!newOrgName.trim()} className="btn-secondary">create</button>
        </div>
        <div className="flex gap-2 pt-2 border-t border-zinc-900 mt-2">
          <input
            value={joinCode}
            onChange={(e) => setJoinCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') joinOrg(); }}
            placeholder="Paste an invite link or code to join an org"
            className="flex-1 input"
          />
          <button onClick={joinOrg} disabled={!joinCode.trim()} className="btn-secondary">join</button>
        </div>
        {joinMsg && (
          <div className={'text-[12px] mt-1 ' + (joinMsg.startsWith('Failed') ? 'text-red-400' : 'text-zinc-400')}>
            {joinMsg}
          </div>
        )}
      </Card>
    </>
  );
}

export default OrganizationTab;
