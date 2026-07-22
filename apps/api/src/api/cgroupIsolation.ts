/**
 * Decide what a heartbeat's cgroupIsolation report should do to hosts.metadata.
 *
 * Pure on purpose (no DB, no clock beyond `now`) so the policy is unit-testable.
 *
 * A degraded host is CORDONED, never quarantined. hostHealthGate() (scheduler.ts)
 * excludes cordoned hosts from NEW placement, while reserveCapacity/scheduleOnHost
 * do not consult it: an existing pinned sandbox can still start and resume. That is
 * deliberate. Missing cgroup caps is a fairness/OOM-shield regression, not a
 * correctness one, and refusing restarts would 503 real customers.
 *
 * Tri-state: `iso === undefined` means the agent did not report (old build), which
 * is UNKNOWN and must never be read as degraded.
 */
export function cgroupIsolationCordon(
  md: any,
  iso: { vmSlice: boolean; reason?: string } | undefined,
  required: boolean,
  now: Date = new Date(),
): { patch: Record<string, unknown>; strip: string[]; event: 'cordon' | 'uncordon' | null } {
  const none = { patch: {}, strip: [] as string[], event: null as null };
  if (iso === undefined) return none;                       // UNKNOWN
  const cordoned    = md?.cordoned === 'true';
  const cordonReason = md?.cordonReason ?? '';
  if (iso.vmSlice === false) {
    if (!required) return none;                             // reporting only
    if (cordoned) return none;                              // ours (idempotent) or someone else's — never steal
    return {
      patch: { cordoned: 'true', cordonReason: 'cgroup_isolation', cordonedAt: now.toISOString() },
      strip: [],
      event: 'cordon',
    };
  }
  // Healthy again: clear ONLY a cordon we placed. Another subsystem's cordon
  // (disk pressure, stuck boots, an operator) stays exactly as it is.
  if (cordoned && cordonReason === 'cgroup_isolation') {
    return { patch: {}, strip: ['cordoned', 'cordonReason', 'cordonedAt'], event: 'uncordon' };
  }
  return none;
}
