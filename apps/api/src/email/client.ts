// Transactional email — a thin wrapper over Resend.
//
// Email is OPTIONAL infra: with no RESEND_API_KEY set, send() is a no-op that
// logs and returns { sent: false }. This mirrors the password-reset gating
// (api/auth.ts → passwordResetEnabled) — local/dev runs without a provider keep
// working, and callers must treat "not sent" as a normal, non-fatal outcome
// (e.g. invites still create their DB row and fall back to a copy link).
//
// The client takes a rendered HTML string; template modules (email/templates/*)
// own the React-Email rendering so this file stays dependency-light.

import { Resend } from 'resend';

// Lazily constructed so importing this module never requires a key. Cached
// across calls once built.
let _resend: Resend | null = null;
function client(): Resend | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  if (!_resend) _resend = new Resend(key);
  return _resend;
}

// True when a provider is configured. Surfaced via GET /v1/auth/config so the
// dashboard knows whether to promise "we emailed them" or show a copy link.
export function emailEnabled(): boolean {
  return !!process.env.RESEND_API_KEY;
}

// The From address. Defaults to a sensible value but a real verified sending
// domain must be set via EMAIL_FROM for delivery to actually succeed.
export function emailFrom(): string {
  return process.env.EMAIL_FROM || 'Platinum <noreply@platinum.dev>';
}

// Base URL the dashboard is served from — used to build links inside emails
// (e.g. the invite accept URL). Falls back to the prod dashboard origin.
export function appBaseUrl(): string {
  return (process.env.APP_BASE_URL || 'https://platinum.dev').replace(/\/+$/, '');
}

export type SendArgs = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

export type SendResult = { sent: boolean; id?: string; error?: string };

// Send one email. Never throws — returns { sent:false, error } on any failure so
// callers can degrade gracefully instead of failing the surrounding request.
export async function sendEmail(args: SendArgs): Promise<SendResult> {
  const resend = client();
  if (!resend) {
    console.warn(`[email] RESEND_API_KEY unset — skipping "${args.subject}" to ${Array.isArray(args.to) ? args.to.join(',') : args.to}`);
    return { sent: false, error: 'email_disabled' };
  }
  try {
    const { data, error } = await resend.emails.send({
      from: emailFrom(),
      to: args.to,
      subject: args.subject,
      html: args.html,
      ...(args.text ? { text: args.text } : {}),
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
    });
    if (error) {
      console.warn(`[email] send failed: ${error.message ?? String(error)}`);
      return { sent: false, error: error.message ?? 'send_failed' };
    }
    return { sent: true, id: data?.id };
  } catch (e: any) {
    console.warn(`[email] send threw: ${e?.message ?? e}`);
    return { sent: false, error: e?.message ?? 'send_threw' };
  }
}
