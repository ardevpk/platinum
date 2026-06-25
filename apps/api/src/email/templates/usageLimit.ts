// Usage limit / usage alert emails — same platinum design language as the
// org-invite template (near-black surface, platinum text, hairline borders,
// sharp edges, a single metallic CTA). Table-based + inline styles for mail-
// client compatibility; all dynamic values are HTML-escaped.
//
// The hero is a gradient banner tinted by the threshold's severity colour, with
// a big square badge carrying a severity-distinct glyph and the percentage, and
// a faint scatter of smaller glyphs behind it. Severity ramps green → amber →
// red → red(blocked); the soft usage-alert is an informational blue.

export type UsageEmailProps =
  | { kind: 'limit'; pct: number; spendUsd: number; limitUsd: number; manageUrl: string; recipientEmail: string }
  | { kind: 'alert'; spendUsd: number; alertUsd: number; manageUrl: string; recipientEmail: string };

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const usd = (n: number) => `$${n.toFixed(2)}`;

// Platinum palette (mirrors invite.ts so the two emails are visibly a set).
const C = {
  bg: '#0a0a0c', card: '#0e0e11', hair: '#1e1e22', machined: '#36363c',
  text: '#e8e8ec', dim: '#a8a8af', faint: '#5e5e64', metalA: '#fafafb', metalB: '#d8d8de',
};
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

// Severity styling. glyph differs per level (◑ filling → ◕ nearly full → ▲
// danger → ⊘ blocked; ⓘ info for the soft alert). All are NON-emoji code points
// on purpose: emoji-presentation glyphs (e.g. ⚠) ignore CSS color and render as
// a fixed yellow in Gmail — these take the severity colour. rgb drives the
// banner tint + faint scatter; grad* are the badge's metallic-in-colour fill.
type Sev = { color: string; gradA: string; gradB: string; rgb: string; glyph: string; label: string };
const SEV = {
  green: { color: '#22c55e', gradA: '#4ade80', gradB: '#16a34a', rgb: '34,197,94',  glyph: '◑', label: 'Heads up' },
  amber: { color: '#f59e0b', gradA: '#fbbf24', gradB: '#d97706', rgb: '245,158,11', glyph: '◕', label: 'Warning' },
  red:   { color: '#ef4444', gradA: '#f87171', gradB: '#dc2626', rgb: '239,68,68',  glyph: '▲', label: 'Critical' },
  block: { color: '#dc2626', gradA: '#ef4444', gradB: '#b91c1c', rgb: '220,38,38',  glyph: '⊘', label: 'Limit reached' },
  info:  { color: '#3b82f6', gradA: '#60a5fa', gradB: '#2563eb', rgb: '59,130,246', glyph: 'ⓘ', label: 'Usage alert' },
} satisfies Record<string, Sev>;

function sevFor(p: UsageEmailProps): Sev {
  if (p.kind === 'alert') return SEV.info;
  if (p.pct >= 100) return SEV.block;
  if (p.pct >= 90) return SEV.red;
  if (p.pct >= 80) return SEV.amber;
  return SEV.green;
}

export function renderUsageEmail(p: UsageEmailProps): { subject: string; html: string; text: string } {
  const s = sevFor(p);
  const blocked = p.kind === 'limit' && p.pct >= 100;

  const subject = p.kind === 'alert'
    ? `Usage alert — ${usd(p.spendUsd)} spent this month`
    : (blocked ? `Usage limit reached — new sandboxes are blocked` : `You've used ${p.pct}% of your usage limit`);

  const heading = p.kind === 'alert'
    ? `Usage alert`
    : (blocked ? `Usage limit reached` : `You've used ${p.pct}% of your limit`);

  const body = p.kind === 'alert'
    ? `Your team's usage has crossed the <span style="color:${C.text};">${usd(p.alertUsd)}</span> alert threshold you set — currently <span style="color:${C.text};">${usd(p.spendUsd)}</span> this month. This is informational only; nothing is blocked.`
    : (blocked
        ? `Your team has reached its usage limit of <span style="color:${C.text};">${usd(p.limitUsd)}</span> this month. New sandbox creation and other spend-increasing requests are now blocked until the limit is raised or the billing period resets.`
        : `Your team has used <span style="color:${C.text};">${usd(p.spendUsd)}</span> of its <span style="color:${C.text};">${usd(p.limitUsd)}</span> monthly usage limit (${p.pct}%). At 100% new spend-increasing requests are blocked.`);

  // Big figure shown in the banner: the percentage for limit mails, the spend
  // for the soft alert (which has no single "percent of limit").
  const bigFigure = p.kind === 'alert' ? usd(p.spendUsd) : `${p.pct}%`;

  // Dispersed scatter of faint severity glyphs AROUND the badge — a 7-column
  // grid of table cells (email-safe; no absolute positioning, which Gmail
  // strips). Glyphs are placed in a zig-zag (no two share a column on adjacent
  // rows) with varying size + rgba opacity, so they read as an evenly-scattered
  // watermark across the whole banner instead of tidy vertical lines.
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
              <div style="font-family:${MONO};font-size:34px;font-weight:600;color:${s.color};margin:14px 0 2px;">${bigFigure}</div>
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
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">${p.kind === 'alert' ? 'Usage alert' : 'Usage limit'}</div>
        <h1 style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">${esc(heading)}</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 24px;">${body}</p>
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-image:linear-gradient(180deg, ${C.metalA} 0%, ${C.metalB} 100%);border:1px solid ${C.machined};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">Manage limits</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          This alert was sent to ${to} because you're a member of this organization. Manage thresholds anytime under Billing &rarr; Limits.
        </p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  const text = p.kind === 'alert'
    ? [`Usage alert`, ``, `Your team's usage crossed the ${usd(p.alertUsd)} alert threshold (currently ${usd(p.spendUsd)} this month). Informational only — nothing is blocked.`, ``, `Manage limits: ${p.manageUrl}`].join('\n')
    : [heading, ``, body.replace(/<[^>]+>/g, ''), ``, `Manage limits: ${p.manageUrl}`].join('\n');

  return { subject, html, text };
}
