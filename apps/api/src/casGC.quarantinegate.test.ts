// The sweep must not move chunks somewhere the fleet cannot follow.
//
// THE FAILURE THIS PREVENTS
// The S3 chunk sweep stopped deleting orphans and started MOVING them into a
// sibling chunks-trash/ prefix, on the argument that a misjudged chunk is then
// recoverable: a reader that still needs it looks in the trash and is served
// (cas/materialize.go, "served from quarantine").
//
// That argument holds only where the reader exists. It ships in the host-agent,
// which rolls separately from the control plane, and until a host carries it
// "quarantined" and "deleted" are the same thing to that host — with the added
// insult that the bytes were sitting right there.
//
// Measured on the real fleet, 2026-08-08: prod had already quarantined 109,963
// objects (107 GiB), the first at 15:37 on 2026-08-07, while the host roll that
// taught hosts to read the trash landed at 19:24 that evening. Nothing enforced
// the ordering — it held because a person remembered it, and the runbook for it
// opens with the words "after the host rollout". A new host install, a
// rollback, or a second region each break that quietly.
import { describe, test, expect } from 'bun:test';
import { quarantineGate, CAS_TRASH_WIRE_VERSION as V } from './casGC';

const h = (id: string, casTrashV: number | null, agentVersion = 'git:abc1234') =>
  ({ id, casTrashV, agentVersion });

describe('quarantine gate', () => {
  test('a fleet that all reads the trash may be swept', () => {
    expect(quarantineGate([h('a', V), h('b', V)]).ok).toBe(true);
  });

  test('a NEWER host does not block — only lagging ones do', () => {
    // A half-rolled fleet where some boxes are already ahead is the normal
    // steady state during a deploy, not a fault.
    expect(quarantineGate([h('a', V), h('b', V + 1)]).ok).toBe(true);
  });

  test('ONE host on an older agent closes the gate, and is named', () => {
    const g = quarantineGate([h('good', V), h('h_old', 0, 'git:deadbee')]);
    expect(g.ok).toBe(false);
    // An operator who cannot tell WHICH box to roll cannot act on the refusal.
    expect(g.reason).toContain('h_old');
    expect(g.reason).toContain('git:deadbee');
  });

  test('a host that never reported the field (NULL) counts as lagging', () => {
    // Absent ⇒ 0 is the whole rollback contract; a NULL column on a row written
    // before the migration must read the same way, not as "assume fine".
    expect(quarantineGate([h('a', null)]).ok).toBe(false);
  });

  test('an empty fleet is refused, not waved through', () => {
    // Either every host is down — no hurry to reclaim — or this CP cannot see
    // the fleet, which is when it is least entitled to move data.
    const g = quarantineGate([]);
    expect(g.ok).toBe(false);
    expect(g.reason).toContain('no ready/draining hosts');
  });

  test('the reason stays readable on a big lagging fleet', () => {
    const g = quarantineGate(Array.from({ length: 40 }, (_, i) => h(`host_${i}`, 0)));
    expect(g.ok).toBe(false);
    expect(g.reason).toContain('40 of 40');
    // Truncated, so a 200-host fleet does not produce an alert nobody reads.
    expect(g.reason!.length).toBeLessThan(500);
  });
});
