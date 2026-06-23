// Renders email templates to the { subject, html, text } shape sendEmail() wants.
// Kept separate from client.ts so the Resend wrapper stays React-free.

import { render } from '@react-email/render';
import { InviteEmail, type InviteEmailProps } from './templates/InviteEmail';

export async function renderInviteEmail(
  props: InviteEmailProps,
): Promise<{ subject: string; html: string; text: string }> {
  const el = <InviteEmail {...props} />;
  const html = await render(el, { pretty: false });
  const text = await render(el, { plainText: true });
  const subject = `${props.inviterName} invited you to join ${props.orgName} on Platinum`;
  return { subject, html, text };
}
