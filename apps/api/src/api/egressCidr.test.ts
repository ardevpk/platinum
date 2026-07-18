// Tests for the egress-policy CIDR validator (Bug 2, Part B). Guards against
// nft-arg injection, malformed input, host-bit/bridge-subnet targets, and the
// list-length cap — while keeping legitimate broad lists (incl. the documented
// kill-all 0.0.0.0/0) working.

import { test, expect } from 'bun:test';
import { egressCidrList, normalizeEgressCidrs } from './egressCidr';

const parse1 = (s: string) => egressCidrList.safeParse([s]);

test('accepts + canonicalizes valid external CIDRs (bare IP → /32; supersets allowed)', () => {
  const r = egressCidrList.safeParse(['1.1.1.1', '8.8.8.8/32', '10.0.0.0/8', '0.0.0.0/0', '169.254.169.254/32', '10.43.0.0/16']);
  expect(r.success).toBe(true);
  if (r.success) expect(r.data).toEqual(['1.1.1.1/32', '8.8.8.8/32', '10.0.0.0/8', '0.0.0.0/0', '169.254.169.254/32', '10.43.0.0/16']);
});

// Bridge-subnet targets (neighbors) — rejected in both modes.
for (const bad of ['10.42.0.0/16', '10.42.0.1/32', '10.42.5.5/32', '10.42.128.0/17']) {
  test(`rejects bridge-subnet target ${bad}`, () => { expect(parse1(bad).success).toBe(false); });
}

// Malformed, out-of-range, IPv6, whitespace, host-bits, and nft-injection inputs.
for (const bad of [
  '256.0.0.1', '10.42.999.1', '010.0.0.1', '1.1.1.1/33', '1.1.1.1/-1', '', 'notacidr',
  '::/0', '2001:db8::/32', ' 1.1.1.1/32', '1.1.1.1 ', '10.42.1.5/16',
  '1.1.1.1/32 accept ; flush ruleset', '1.1.1.1/32 accept ip daddr 10.42.0.9 accept',
]) {
  test(`rejects invalid/injection input ${JSON.stringify(bad)}`, () => { expect(parse1(bad).success).toBe(false); });
}

test('rejects a list longer than 64 entries', () => {
  const many = Array.from({ length: 65 }, (_, i) => `1.1.${(i >> 8) & 255}.${i & 255}/32`);
  expect(egressCidrList.safeParse(many).success).toBe(false);
});

test('normalizeEgressCidrs canonicalizes + dedupes', () => {
  expect(normalizeEgressCidrs(['1.1.1.1', '1.1.1.1/32', '8.8.8.8/32'])).toEqual(['1.1.1.1/32', '8.8.8.8/32']);
});

test('omitted list defaults to []', () => {
  const r = egressCidrList.safeParse(undefined);
  expect(r.success).toBe(true);
  if (r.success) expect(r.data).toEqual([]);
});

test('one bad entry fails the whole list (no partial apply)', () => {
  expect(egressCidrList.safeParse(['1.1.1.1/32', '10.42.0.5/32']).success).toBe(false);
});
