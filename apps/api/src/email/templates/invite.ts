// Org-invite email — hand-rolled HTML in the platinum design language (no React
// deps). Table-based layout + inline styles for email-client compatibility; all
// user-supplied values are HTML-escaped. Real fonts don't load in most mail
// clients, so we ride a monospace fallback stack to keep the technical feel.
//
// Visual language mirrors the dashboard: near-black surface, platinum text,
// hairline borders, sharp edges (border-radius:0), a single metallic CTA.

export type InviteEmailProps = {
  orgName: string;
  inviterName: string;
  role: 'admin' | 'member';
  acceptUrl: string;
  recipientEmail: string;
  expiresAt: Date;
};

// "Jul 22" — short, unambiguous across most locales, no time-of-day noise (a
// 7-day TTL is a coarse enough signal). en-US locale is stable & readable in
// the email footer regardless of the recipient's browser locale.
function fmtExpiry(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const ROLE_BLURB: Record<InviteEmailProps['role'], string> = {
  admin: 'Admin — can manage members, invites, and resources.',
  member: 'Member — can use the org and view the team.',
};

// Platinum palette (subset of the dashboard's --pt-* tokens).
const C = {
  bg: '#0a0a0c',
  card: '#0e0e11',
  hair: '#1e1e22',
  machined: '#36363c',
  text: '#e8e8ec',
  dim: '#a8a8af',
  faint: '#5e5e64',
  metalA: '#fafafb',
  metalB: '#d8d8de',
};
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

export function renderInviteEmail(p: InviteEmailProps): { subject: string; html: string; text: string } {
  const role: InviteEmailProps['role'] = p.role === 'admin' ? 'admin' : 'member';
  const org = esc(p.orgName);
  const inviter = esc(p.inviterName);
  const to = esc(p.recipientEmail);
  const url = esc(p.acceptUrl);
  const blurb = esc(ROLE_BLURB[role]);
  const expiry = esc(fmtExpiry(p.expiresAt));

  const subject = `${p.inviterName} invited you to join ${p.orgName} on Platinum`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.bg};">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:520px;max-width:100%;background:${C.card};border:1px solid ${C.hair};border-radius:0;">
      <!-- brand bar -->
      <tr><td style="padding:20px 28px;border-bottom:1px solid ${C.hair};">
        <span style="font-family:${MONO};font-size:11px;letter-spacing:0.22em;text-transform:uppercase;color:${C.dim};">Platinum</span>
      </td></tr>
      <!-- body -->
      <tr><td style="padding:32px 28px 8px;">
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">Organization invite</div>
        <h1 style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">Join ${org}</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 16px;">
          <span style="color:${C.text};">${inviter}</span> invited you to collaborate in <span style="color:${C.text};">${org}</span> on Platinum.
        </p>
        <!-- role -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;border:1px solid ${C.hair};border-radius:0;">
          <tr><td style="padding:12px 14px;font-family:${MONO};font-size:12px;color:${C.dim};">
            <span style="color:${C.faint};text-transform:uppercase;letter-spacing:0.12em;font-size:10px;">Your role&nbsp;&nbsp;</span>${blurb}
          </td></tr>
        </table>
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-image:linear-gradient(180deg, ${C.metalA} 0%, ${C.metalB} 100%);border:1px solid ${C.machined};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">Accept invitation</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          Sent to <span style="color:${C.dim};">${to}</span> &middot; Expires ${expiry}.
        </p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  const text = [
    `${p.inviterName} invited you to join ${p.orgName} on Platinum.`,
    ``,
    `Role: ${ROLE_BLURB[role]}`,
    ``,
    `Accept the invitation:`,
    p.acceptUrl,
    ``,
    `Sent to ${p.recipientEmail} · Expires ${fmtExpiry(p.expiresAt)}.`,
  ].join('\n');

  return { subject, html, text };
}
