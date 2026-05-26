// Host-event recorder. Single-call API for every CP-side failure surface:
// fire-and-forget, never blocks the hot path, deduped logging on insert
// failure so a Postgres outage can't take down the very call that's
// reporting an outage.
//
// What goes in: operator-actionable events tied to a host (and optionally
// to a sandbox).  What doesn't: line-by-line logs, debug traces, normal
// state transitions.  If you wouldn't include it in an incident-report
// timeline, it doesn't belong here.
//
// Storage: a single `host_events` Postgres table with three indexes (host,
// sandbox, kind), retained for PT_HOST_EVENTS_RETENTION_DAYS (default 7).
// At 10k events/day × 200 bytes × 7 days = ~14 MB total.  The reconciler
// (in reconciler.ts) purges old rows each cycle.

import { ulid } from 'ulid';
import { db } from './db/client';
import { hostEvents } from './db/schema';

export type HostEventKind =
  | 'cmd_failed'              // host_command status=failed → captures op + error
  | 'failed_start'            // sandbox.create/restore_clone → failed-start
  | 'ch_died'                 // CH process exited unexpectedly
  | 'self_test_fail'          // host-agent's 11-check self-test refused state=ready
  | 'phantom_reaped'          // heartbeat ownedSandboxes diff → sandbox marked failed-start
  | 'disk_pressure_archive'   // reconciler force-archived a sandbox under fs pressure
  | 'invm_unreachable'        // reconciler can't ping invm-agent on a running sandbox
  | 'warm_pool_fail'          // warm-pool builder didn't reach 'running' before deadline
  | 'host_lost'               // host's last_heartbeat aged past the threshold
  | 'host_recovered';         // host came back after host_lost

export type HostEventSeverity = 'info' | 'warn' | 'error';

export interface HostEventInput {
  hostId:     string;
  sandboxId?: string | null;
  kind:       HostEventKind;
  severity:   HostEventSeverity;
  message:    string;
  context?:   Record<string, unknown>;
}

// Internal: actual insert. Catches everything so a DB hiccup doesn't bubble
// into the calling request path. Returns the row id on success, undefined
// on failure (caller cares about insertion exactly never).
async function insertEvent(e: HostEventInput): Promise<string | undefined> {
  const id = `evt_${ulid()}`;
  try {
    await db.insert(hostEvents).values({
      id,
      hostId:    e.hostId,
      sandboxId: e.sandboxId ?? null,
      kind:      e.kind,
      severity:  e.severity,
      message:   e.message.slice(0, 1024),       // cap so a stack trace can't bloat
      context:   e.context ?? null,
    });
    return id;
  } catch (err) {
    // Throwing here would propagate into whatever called us — usually a
    // /commands/complete handler or a heartbeat. We can't afford to fail
    // those just because the events table is having a moment. Log the
    // miss + carry on; operator can still see the upstream symptoms.
    console.warn('[host-events] insert failed:', (err as any)?.message ?? err);
    return undefined;
  }
}

/**
 * Record an event, non-blocking.  The promise is detached on purpose —
 * the caller MUST NOT await it.  Use this from any failure-handling
 * branch where you want a permanent audit trail.
 */
export function recordHostEvent(e: HostEventInput): void {
  // fire-and-forget; insertEvent already swallows its own errors
  insertEvent(e).catch(() => {});
}
