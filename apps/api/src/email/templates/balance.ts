// Credit-balance emails — the same platinum design language as usageLimit.ts and
// invite.ts (near-black surface, platinum text, hairline borders, sharp edges, a
// single metallic CTA). Table-based + inline styles for mail-client
// compatibility; all dynamic values are HTML-escaped.
//
// Two kinds, both edge-triggered by billingNotify.ts (sent on CROSSING a
// threshold, never re-sent while the org sits in the same state):
//
//   balance_low        — balance fell below billing.low_balance_warn_usd but is
//                        still above zero. Nothing is blocked yet.
//   credits_exhausted  — balance is at or below zero. New sandboxes are refused
//                        now, and running ones are STOPPED (never deleted, disk
//                        kept) once the negative-grace window expires — so this
//                        mail carries the deadline.
//
// The hero mirrors usageLimit.ts: a gradient banner tinted by severity, a square
// badge with a severity glyph, and a faint scatter of the same glyph behind it.

export type BalanceEmailProps =
  | {
      kind: 'balance_low';
      balanceUsd: number;
      thresholdUsd: number;
      manageUrl: string;
      recipientEmail: string;
    }
  | {
      kind: 'credits_exhausted';
      balanceUsd: number;
      /** billing.negative_grace_minutes at send time. */
      graceMinutes: number;
      /** negative_since + graceMinutes, ISO. Null when the clock hasn't started. */
      graceDeadlineIso: string | null;
      manageUrl: string;
      recipientEmail: string;
    };

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Signed, so a negative balance reads "-$1.20" rather than "$-1.20".
const usd = (n: number) => (n < 0 ? `-$${Math.abs(n).toFixed(2)}` : `$${n.toFixed(2)}`);

// Human grace window: "60 minutes" / "2 hours" / "3 days". Kept coarse on
// purpose — the exact deadline is printed alongside it.
function humanMinutes(m: number): string {
  if (!Number.isFinite(m) || m <= 0) return 'immediately';
  if (m < 90) return `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'}`;
  const h = m / 60;
  if (h < 48) return `${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'}`;
  return `${Math.round(h / 24)} day${Math.round(h / 24) === 1 ? '' : 's'}`;
}

// UTC, minute precision — an email has no timezone context, so say so.
function stampUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// Platinum palette (mirrors usageLimit.ts / invite.ts so the set is visibly one family).
const C = {
  bg: '#0a0a0c', card: '#0e0e11', hair: '#1e1e22', machined: '#36363c',
  text: '#e8e8ec', dim: '#a8a8af', faint: '#5e5e64', metalA: '#fafafb', metalB: '#d8d8de',
};
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

// Severity styling, same contract as usageLimit.ts: NON-emoji code points only
// (emoji-presentation glyphs ignore CSS color in Gmail and render a fixed
// yellow). ◔ = draining, ⊘ = blocked.
type Sev = { color: string; gradA: string; gradB: string; rgb: string; glyph: string; label: string };
const SEV = {
  amber: { color: '#f59e0b', gradA: '#fbbf24', gradB: '#d97706', rgb: '245,158,11', glyph: '◔', label: 'Low credits' },
  block: { color: '#dc2626', gradA: '#ef4444', gradB: '#b91c1c', rgb: '220,38,38',  glyph: '⊘', label: 'Credits exhausted' },
} satisfies Record<string, Sev>;

export function renderBalanceEmail(p: BalanceEmailProps): { subject: string; html: string; text: string } {
  const exhausted = p.kind === 'credits_exhausted';
  const s = exhausted ? SEV.block : SEV.amber;

  const subject = exhausted
    ? 'Out of credits — new sandboxes are blocked'
    : `Low credits — ${usd(p.balanceUsd)} remaining`;

  const heading = exhausted ? 'Your credit balance is exhausted' : 'Your credit balance is running low';

  const eyebrow = exhausted ? 'Credits exhausted' : 'Low credits';

  // What happens next, in plain terms. The stop/delete distinction is the single
  // most important sentence in this email: sandboxes are STOPPED, disk is kept,
  // and a top-up brings them back — nothing is ever deleted for non-payment.
  const graceLine = exhausted
    ? (p.graceDeadlineIso
        ? `Running sandboxes keep going for another ${esc(humanMinutes(p.graceMinutes))} — until <span style="color:${C.text};">${esc(stampUtc(p.graceDeadlineIso))}</span> — and are then <span style="color:${C.text};">stopped</span>.`
        : `Running sandboxes are <span style="color:${C.text};">stopped</span> once the ${esc(humanMinutes(p.graceMinutes))} grace window from going negative expires.`)
    : '';

  const body = exhausted
    ? `Your balance is <span style="color:${C.text};">${usd(p.balanceUsd)}</span>. New sandboxes, starts, resumes, clones and forks are refused until you add credits. ${graceLine}`
    : `Your balance is <span style="color:${C.text};">${usd(p.balanceUsd)}</span>, below the <span style="color:${C.text};">${usd(p.thresholdUsd)}</span> low-credit threshold. Nothing is blocked yet — at ${usd(0)} new sandboxes are refused and running ones are stopped after a grace window.`;

  // Reassurance block, exhausted only. Data loss is the fear this defuses.
  const reassure = exhausted
    ? `<p style="font-family:${MONO};font-size:13px;line-height:1.6;color:${C.faint};margin:0 0 24px;">Stopped sandboxes are never deleted for non-payment: the disk is kept and each one starts again where it left off as soon as the balance is positive.</p>`
    : '';

  const bigFigure = usd(p.balanceUsd);

  // Dispersed scatter of faint severity glyphs AROUND the badge — a 7-column
  // grid of table cells (email-safe; Gmail strips absolute positioning), placed
  // in a zig-zag with varying size + rgba opacity so it reads as a watermark.
  const g = (size: number, a: number, v: 'top' | 'middle' | 'bottom' = 'middle', w?: string) =>
    `<td${w ? ` width="${w}"` : ''} align="center" valign="${v}" style="font-family:${MONO};font-size:${size}px;line-height:1;color:rgba(${s.rgb},${a});">${s.glyph}</td>`;
  const e = (w?: string) => `<td${w ? ` width="${w}"` : ''}>&nbsp;</td>`;

  const url = esc(p.manageUrl);
  const to = esc(p.recipientEmail);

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
      <!-- hero banner: gradient tint + dispersed severity glyphs around the badge -->
      <tr><td bgcolor="${C.card}" style="padding:24px 22px 22px;border-bottom:1px solid ${C.hair};background:${C.card};background-image:linear-gradient(135deg, rgba(${s.rgb},0.22) 0%, rgba(${s.rgb},0.06) 45%, ${C.card} 100%);">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout:fixed;">
          <!-- top scatter band: glyphs at cols 1,3,5,7 -->
          <tr>
            ${g(14, 0.18, 'middle', '14%')}${e('14%')}${g(11, 0.10, 'top', '14%')}${e('15%')}${g(16, 0.20, 'middle', '14%')}${e('15%')}${g(12, 0.13, 'top', '14%')}
          </tr>
          <!-- badge row: glyph at col2 (left) and col6 (right) flanking the centre block -->
          <tr>
            ${e()}${g(17, 0.20, 'top')}
            <td colspan="3" rowspan="3" align="center" valign="middle" style="padding:6px 0;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr>
                <td bgcolor="${s.color}" width="64" height="64" align="center" valign="middle" style="background:${s.color};background-image:linear-gradient(180deg, ${s.gradA} 0%, ${s.gradB} 100%);width:64px;height:64px;border:1px solid rgba(${s.rgb},0.6);border-radius:0;">
                  <span style="font-family:${MONO};font-size:30px;line-height:64px;color:#0a0a0c;font-weight:700;">${s.glyph}</span>
                </td>
              </tr></table>
              <div style="font-family:${MONO};font-size:34px;font-weight:600;color:${s.color};margin:14px 0 2px;">${esc(bigFigure)}</div>
              <div style="font-family:${MONO};font-size:10px;letter-spacing:0.2em;text-transform:uppercase;color:${C.dim};">${s.label}</div>
            </td>
            ${g(12, 0.12, 'top')}${e()}
          </tr>
          <!-- col1 (left) + col7 (right) -->
          <tr>
            ${g(13, 0.14, 'middle')}${e()}${e()}${g(16, 0.18, 'middle')}
          </tr>
          <!-- col2 (left) + col6 (right) -->
          <tr>
            ${e()}${g(11, 0.10, 'bottom')}${g(18, 0.20, 'bottom')}${e()}
          </tr>
          <!-- bottom band: cols 2,4,6 (offset from the top band) -->
          <tr>
            ${e()}${g(12, 0.12, 'middle')}${e()}${g(17, 0.20, 'middle')}${e()}${g(11, 0.10, 'middle')}${e()}
          </tr>
        </table>
      </td></tr>
      <!-- body -->
      <tr><td style="padding:30px 28px 8px;">
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">${eyebrow}</div>
        <h1 style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">${esc(heading)}</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 ${reassure ? '16px' : '24px'};">${body}</p>
        ${reassure}
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-image:linear-gradient(180deg, ${C.metalA} 0%, ${C.metalB} 100%);border:1px solid ${C.machined};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">Add credits</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          This notice was sent to ${to} because you manage billing for this organization. Balance, ledger and auto top-up live under Billing.
        </p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  const stripped = (h: string) => h.replace(/<[^>]+>/g, '');
  const text = exhausted
    ? [
        heading, '',
        stripped(body), '',
        'Stopped sandboxes are never deleted for non-payment: the disk is kept and each one starts again where it left off as soon as the balance is positive.', '',
        `Add credits: ${p.manageUrl}`,
      ].join('\n')
    : [heading, '', stripped(body), '', `Add credits: ${p.manageUrl}`].join('\n');

  return { subject, html, text };
}
