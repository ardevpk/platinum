/**
 * The security contact document (RFC 9116).
 *
 * `Expires` is computed rather than hard-coded: a stale security.txt is worse
 * than none, and a literal date in a route file is the kind of thing that rots
 * silently. One year out, evaluated when the page is generated.
 */

/**
 * The human who answers security reports (the same address the dashboard shows
 * a locked-out user). A second contact would normally be the GitHub advisory
 * form, but this repository is private, so an outsider following that link
 * would hit a 404 — one honest address beats two where one is broken.
 */
export const SECURITY_CONTACT = 'mailto:marko@kortix.ai';

export function securityTxt(now: Date = new Date()): string {
  const expires = new Date(now.getTime());
  expires.setUTCFullYear(expires.getUTCFullYear() + 1);
  return [
    `Contact: ${SECURITY_CONTACT}`,
    `Expires: ${expires.toISOString().replace(/\.\d{3}Z$/, 'Z')}`,
    'Preferred-Languages: en',
    `Canonical: https://www.platinum.dev/.well-known/security.txt`,
  ].join('\n') + '\n';
}
