import { describe, expect, test } from 'bun:test';

import {
  CONTENT_SECURITY_POLICY,
  SECURITY_HEADERS,
} from '../lib/security-headers';

function directive(name) {
  const part = CONTENT_SECURITY_POLICY.split(';')
    .map((s) => s.trim())
    .find((s) => s === name || s.startsWith(`${name} `));
  return part ?? null;
}

function values(name) {
  const part = directive(name);
  return part === null ? null : part.split(/\s+/).slice(1);
}

describe('security headers', () => {
  test('the policy blocks clickjacking, plugins and <base> hijacking', () => {
    expect(values('frame-ancestors')).toEqual(["'self'"]);
    expect(values('object-src')).toEqual(["'none'"]);
    expect(values('base-uri')).toEqual(["'self'"]);
    expect(values('form-action')).toEqual(["'self'"]);
    expect(directive('default-src')).toBe("default-src 'self'");
  });

  test('scripts are same-origin plus inline, never a wildcard host', () => {
    const scriptSrc = values('script-src');
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain("'unsafe-inline'");
    // The App Router needs inline bootstrap; eval is only needed for dev.
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc.some((v) => v === '*' || v === 'https:')).toBe(false);
  });

  test('connections are same-origin or the control plane by host', () => {
    const connect = values('connect-src');
    expect(connect).toContain("'self'");
    expect(connect).toContain('https://*.platinum.dev');
    // A bare https: would let any host be a collector.
    expect(connect).not.toContain('https:');
  });

  test('sandbox previews stay framable: frame-src allows https', () => {
    expect(values('frame-src')).toContain('https:');
  });

  test('the response headers carry the fetch-metadata and framing guards', () => {
    const byKey = new Map(SECURITY_HEADERS.map((h) => [h.key, h.value]));
    expect(byKey.get('Content-Security-Policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(byKey.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(byKey.get('X-Content-Type-Options')).toBe('nosniff');
    expect(byKey.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(byKey.get('Permissions-Policy')).toContain('camera=()');
    expect(byKey.get('Cross-Origin-Opener-Policy')).toBe(
      'same-origin-allow-popups',
    );
  });

  test('no header is duplicated under two names or left empty', () => {
    const keys = SECURITY_HEADERS.map((h) => h.key.toLowerCase());
    expect(new Set(keys).size).toBe(keys.length);
    for (const header of SECURITY_HEADERS) {
      expect(header.key.length).toBeGreaterThan(0);
      expect(header.value.length).toBeGreaterThan(0);
    }
  });
});
