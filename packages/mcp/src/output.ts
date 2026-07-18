// Output discipline for tool results.
//
// Claude Code silently truncates MCP tool responses around ~25k tokens on the
// client side — the agent never learns data was lost. So every text payload is
// capped SERVER-side, well under that, with an explicit signposted tail telling
// the model what was cut and how to get the rest. Signposted truncation is the
// only defense that keeps the agent's world-model correct.

/** Per-payload byte budget. Two capped payloads (stdout+stderr) stay well
 *  under the client-side ceiling. */
export const MAX_TEXT_BYTES = 50_000;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: false });

export interface Capped {
  text: string;
  truncated: boolean;
  totalBytes: number;
  shownBytes: number;
}

/** Cap `text` to `max` bytes on a UTF-8 boundary. No marker is appended here —
 *  callers add a context-appropriate signpost (offset hint, "narrow the
 *  pattern", …) so the guidance matches the tool. */
export function capBytes(text: string, max = MAX_TEXT_BYTES): Capped {
  const bytes = enc.encode(text);
  if (bytes.length <= max) {
    return { text, truncated: false, totalBytes: bytes.length, shownBytes: bytes.length };
  }
  // Back off to a UTF-8 sequence start so we never emit a replacement char.
  let end = max;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return {
    text: dec.decode(bytes.subarray(0, end)),
    truncated: true,
    totalBytes: bytes.length,
    shownBytes: end,
  };
}

/** Cap a list, reporting how many entries were dropped. */
export function capList<T>(items: T[], max: number): { items: T[]; truncated: boolean; total: number } {
  if (items.length <= max) return { items, truncated: false, total: items.length };
  return { items: items.slice(0, max), truncated: true, total: items.length };
}

/** Standard signpost for a capped stream (stdout/stderr/file content). */
export function truncationNote(c: Capped, hint: string): string {
  if (!c.truncated) return '';
  return `\n[truncated — showing ${c.shownBytes} of ${c.totalBytes} bytes; ${hint}]`;
}
