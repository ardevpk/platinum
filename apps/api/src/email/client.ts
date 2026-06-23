// Transactional email via Mailtrap's send API. Matches the kortix house pattern
// (best-effort, no React/template dependencies, graceful skip when unconfigured).
//
// With no MAILTRAP_API_TOKEN set, sendEmail() is a logged no-op returning
// { sent:false, skipped:true } so local/dev and unconfigured deploys keep
// working and callers treat "not sent" as a normal, non-fatal outcome (e.g.
// invites still create their DB row and fall back to a copy link).
//
// The request is bounded by a 10s AbortSignal timeout so a slow/hung Mailtrap
// can't stall the invite handler or pile up in-flight workers.

const MAILTRAP_SEND_URL = 'https://send.api.mailtrap.io/api/send';

// True when a provider is configured. Surfaced via GET /v1/auth/config so the
// dashboard knows whether to promise delivery or show a copy-link fallback.
export function emailEnabled(): boolean {
  return !!process.env.MAILTRAP_API_TOKEN;
}

// The From identity. A real verified sending domain must back MAILTRAP_FROM_EMAIL
// for delivery to actually succeed.
export function emailFrom(): { email: string; name: string } {
  return {
    email: process.env.MAILTRAP_FROM_EMAIL || 'noreply@platinum.dev',
    name: process.env.MAILTRAP_FROM_NAME || 'Platinum',
  };
}

// Base URL the dashboard is served from — used to build links inside emails
// (the invite accept URL). Prefers the existing PT_PUBLIC_APP_ORIGIN so the link
// matches wherever the app actually runs (incl. localhost in dev).
export function appBaseUrl(): string {
  return (process.env.PT_PUBLIC_APP_ORIGIN || process.env.APP_BASE_URL || 'https://platinum.dev').replace(/\/+$/, '');
}

export type SendArgs = {
  to: string;
  subject: string;
  html: string;
  text?: string;
  category?: string;
};

export type SendResult = { sent: boolean; skipped?: boolean; status?: number; error?: string };

// Send one email. Never throws — returns { sent:false, ... } on any failure so
// callers can degrade gracefully instead of failing the surrounding request.
export async function sendEmail(args: SendArgs): Promise<SendResult> {
  const token = process.env.MAILTRAP_API_TOKEN;
  if (!token) {
    console.warn(`[email] MAILTRAP_API_TOKEN unset — skipping "${args.subject}" to ${args.to}`);
    return { sent: false, skipped: true };
  }
  try {
    const res = await fetch(MAILTRAP_SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: emailFrom(),
        to: [{ email: args.to }],
        subject: args.subject,
        html: args.html,
        ...(args.text ? { text: args.text } : {}),
        ...(args.category ? { category: args.category } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[email] Mailtrap ${res.status}: ${body}`);
      return { sent: false, status: res.status, error: body || res.statusText || 'send_failed' };
    }
    return { sent: true, status: res.status };
  } catch (e: any) {
    console.warn(`[email] send failed: ${e?.message ?? e}`);
    return { sent: false, error: e?.message ?? 'send_failed' };
  }
}
