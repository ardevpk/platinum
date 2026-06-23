// Org-invite email — branded to the platinum design language (deep near-black
// surface, platinum text, hairline borders, sharp edges, JetBrains-Mono labels,
// a single high-key metallic CTA). Palette mirrors apps/web/app/_landing/landing.css
// (--pt-* tokens) so the email reads as the same product as the dashboard.
//
// Rendered to a static HTML string by render() (see ./render.ts). Email clients
// are hostile to modern CSS, so everything is inline styles on table-ish block
// elements via @react-email/components, which handles the cross-client quirks.

import {
  Html, Head, Body, Container, Section, Text, Heading, Button, Hr, Link, Preview,
} from '@react-email/components';

export type InviteEmailProps = {
  orgName: string;
  inviterName: string;   // display name or email of whoever sent the invite
  role: 'admin' | 'member';
  acceptUrl: string;
  recipientEmail: string;
};

// Platinum palette (subset of landing.css --pt-* tokens).
const C = {
  bg: '#0a0a0c',       // --pt-950 deep bg
  surface: '#0e0e11',  // --pt-900 surface
  hair: '#1e1e22',     // --pt-800 hairline border
  machined: '#36363c', // --pt-machined border-on-hover
  text: '#e8e8ec',     // --pt-200 primary text
  dim: '#a8a8af',      // --pt-400 secondary text
  faint: '#5e5e64',    // --pt-600 captions
  metalA: '#fafafb',
  metalB: '#d8d8de',
} as const;

const mono = "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace";

const roleBlurb: Record<InviteEmailProps['role'], string> = {
  admin: 'Admin — can manage members, invites, and resources.',
  member: 'Member — can use the org and view the team.',
};

export function InviteEmail({ orgName, inviterName, role, acceptUrl, recipientEmail }: InviteEmailProps) {
  return (
    <Html>
      <Head />
      <Preview>{`${inviterName} invited you to join ${orgName} on Platinum`}</Preview>
      <Body style={{ backgroundColor: C.bg, margin: 0, padding: '32px 0', fontFamily: mono, color: C.text }}>
        <Container style={{ width: '100%', maxWidth: 520, margin: '0 auto', backgroundColor: C.surface, border: `1px solid ${C.hair}` }}>
          {/* Brand bar */}
          <Section style={{ padding: '20px 28px', borderBottom: `1px solid ${C.hair}` }}>
            <Text style={{ margin: 0, fontFamily: mono, fontSize: 11, letterSpacing: '0.22em', textTransform: 'uppercase', color: C.dim }}>
              Platinum
            </Text>
          </Section>

          {/* Body */}
          <Section style={{ padding: '32px 28px 8px' }}>
            <Text style={{ margin: '0 0 6px', fontFamily: mono, fontSize: 10, letterSpacing: '0.18em', textTransform: 'uppercase', color: C.faint }}>
              Organization invite
            </Text>
            <Heading as="h1" style={{ margin: '0 0 18px', fontWeight: 500, fontSize: 22, lineHeight: '1.3', color: C.metalA }}>
              Join {orgName}
            </Heading>
            <Text style={{ margin: '0 0 16px', fontSize: 14, lineHeight: '1.6', color: C.dim }}>
              <span style={{ color: C.text }}>{inviterName}</span> invited you to collaborate in{' '}
              <span style={{ color: C.text }}>{orgName}</span> on Platinum.
            </Text>

            {/* Role chip-ish line */}
            <Section style={{ border: `1px solid ${C.hair}`, padding: '12px 14px', margin: '0 0 24px' }}>
              <Text style={{ margin: 0, fontFamily: mono, fontSize: 12, color: C.dim }}>
                <span style={{ color: C.faint, textTransform: 'uppercase', letterSpacing: '0.12em', fontSize: 10 }}>Your role&nbsp;&nbsp;</span>
                {roleBlurb[role]}
              </Text>
            </Section>

            {/* CTA */}
            <Button
              href={acceptUrl}
              style={{
                display: 'inline-block',
                backgroundColor: C.metalA,
                backgroundImage: `linear-gradient(180deg, ${C.metalA} 0%, ${C.metalB} 100%)`,
                color: '#0a0a0c',
                fontFamily: mono,
                fontSize: 12,
                fontWeight: 600,
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
                textDecoration: 'none',
                padding: '12px 22px',
                border: `1px solid ${C.machined}`,
              }}
            >
              Accept invitation
            </Button>

            <Text style={{ margin: '20px 0 0', fontSize: 12, lineHeight: '1.6', color: C.faint }}>
              Or paste this link into your browser:
            </Text>
            <Link href={acceptUrl} style={{ fontFamily: mono, fontSize: 12, color: C.dim, wordBreak: 'break-all' }}>
              {acceptUrl}
            </Link>
          </Section>

          <Hr style={{ borderColor: C.hair, margin: '24px 0 0' }} />

          {/* Footer */}
          <Section style={{ padding: '16px 28px 24px' }}>
            <Text style={{ margin: 0, fontFamily: mono, fontSize: 11, lineHeight: '1.6', color: C.faint }}>
              This invite was sent to {recipientEmail} and expires in 7 days. If you weren’t expecting it,
              you can safely ignore this email — no account is created until you accept.
            </Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

export default InviteEmail;
