// output.ts — byte-accurate capping + signposted truncation.

import { describe, it, expect } from 'bun:test';
import { capBytes, capList, truncationNote, MAX_TEXT_BYTES } from '../src/output.js';

const enc = new TextEncoder();

describe('capBytes', () => {
  it('passes short (under-cap) text through untouched', () => {
    const c = capBytes('hello world', 100);
    expect(c.truncated).toBe(false);
    expect(c.text).toBe('hello world');
    expect(c.totalBytes).toBe(11);
    expect(c.shownBytes).toBe(11);
  });

  it('treats an exactly-at-cap payload as NOT truncated', () => {
    const c = capBytes('abcde', 5); // 5 ASCII bytes, cap 5
    expect(c.truncated).toBe(false);
    expect(c.text).toBe('abcde');
    expect(c.totalBytes).toBe(5);
    expect(c.shownBytes).toBe(5);
  });

  it('truncates ON a UTF-8 boundary — no replacement char when the cap splits a multibyte char', () => {
    // '€' = 3 bytes (E2 82 AC). 10 of them = 30 bytes. Cap 20 lands mid-char
    // (byte 20 is the 3rd byte of the 7th '€'): the backoff must drop the whole
    // partial char, yielding 6 clean '€' and NO U+FFFD.
    const s = '€'.repeat(10);
    expect(enc.encode(s).length).toBe(30);

    const c = capBytes(s, 20);
    expect(c.truncated).toBe(true);
    expect(c.totalBytes).toBe(30);
    expect(c.text).toBe('€'.repeat(6)); // trimmed to a boundary, not 6.67 chars
    expect(c.shownBytes).toBe(18); // 6 full chars * 3 bytes
    expect(c.text).not.toContain('�'); // no replacement character
    // Re-encoding the kept text never exceeds the cap.
    expect(enc.encode(c.text).length).toBeLessThanOrEqual(20);
  });

  it('caps a multibyte payload whose boundary sits one byte past a full char', () => {
    // Cap exactly on a char boundary (byte 21 == start of 8th char): keep 7.
    const s = '€'.repeat(10);
    const c = capBytes(s, 21);
    expect(c.text).toBe('€'.repeat(7));
    expect(c.shownBytes).toBe(21);
    expect(c.text).not.toContain('�');
  });

  it('defaults the cap to MAX_TEXT_BYTES (50000) and marks large payloads', () => {
    const big = 'A'.repeat(100_000);
    const c = capBytes(big);
    expect(c.truncated).toBe(true);
    expect(c.shownBytes).toBe(MAX_TEXT_BYTES);
    expect(enc.encode(c.text).length).toBeLessThanOrEqual(MAX_TEXT_BYTES);
  });
});

describe('capList', () => {
  it('passes an under-cap list through untouched', () => {
    const r = capList([1, 2, 3], 10);
    expect(r.truncated).toBe(false);
    expect(r.items).toEqual([1, 2, 3]);
    expect(r.total).toBe(3);
  });

  it('reports total and slices when over the cap', () => {
    const r = capList([1, 2, 3, 4, 5], 3);
    expect(r.truncated).toBe(true);
    expect(r.items).toEqual([1, 2, 3]);
    expect(r.total).toBe(5);
  });

  it('is not truncated at exactly the cap', () => {
    const r = capList([1, 2, 3], 3);
    expect(r.truncated).toBe(false);
    expect(r.items.length).toBe(3);
  });
});

describe('truncationNote', () => {
  it('formats a signpost for a truncated payload', () => {
    const note = truncationNote(
      { text: 'x', truncated: true, totalBytes: 30, shownBytes: 18 },
      're-run and pipe through head/tail/grep to narrow it',
    );
    expect(note).toBe(
      '\n[truncated — showing 18 of 30 bytes; re-run and pipe through head/tail/grep to narrow it]',
    );
  });

  it('returns an empty string when nothing was truncated', () => {
    const note = truncationNote(
      { text: 'x', truncated: false, totalBytes: 1, shownBytes: 1 },
      'hint',
    );
    expect(note).toBe('');
  });
});
