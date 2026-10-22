import { describe, expect, test } from 'bun:test';

import { securityTxt, SECURITY_CONTACT } from '../lib/security-txt';

describe('security.txt', () => {
  test('names a reachable contact and a future Expires (RFC 9116)', () => {
    const now = new Date('2026-10-23T00:00:00Z');
    const body = securityTxt(now);
    expect(body).toContain(`Contact: ${SECURITY_CONTACT}`);
    expect(SECURITY_CONTACT.startsWith('mailto:')).toBe(true);

    const expires = /^Expires: (.+)$/m.exec(body)?.[1];
    expect(expires).toBeDefined();
    expect(new Date(expires).getTime()).toBeGreaterThan(now.getTime());
    // A year out, not a decade: the point is that it gets re-read.
    expect(new Date(expires).getUTCFullYear()).toBe(now.getUTCFullYear() + 1);
  });

  test('is the canonical well-known copy and is plain text', () => {
    const body = securityTxt(new Date('2026-10-23T00:00:00Z'));
    expect(body).toContain(
      'Canonical: https://www.platinum.dev/.well-known/security.txt',
    );
    expect(body).toContain('Preferred-Languages: en');
    expect(body.endsWith('\n')).toBe(true);
  });
});
