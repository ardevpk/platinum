'use client';

// Admin route is a tiny stub that dynamic-imports the real app with
// ssr:false. The real app (./admin-app) does `import { Terminal } from
// 'xterm'` at module top-level, and xterm touches `self` at evaluation
// time — which crashes Node SSR (`ReferenceError: self is not defined`).
// Skipping SSR for this surface is fine: admin is a fully client-side
// SPA, behind Google OAuth, never indexed.

import dynamic from 'next/dynamic';

const AdminApp = dynamic(() => import('./admin-app'), { ssr: false });

export default function Page() {
  return <AdminApp />;
}
