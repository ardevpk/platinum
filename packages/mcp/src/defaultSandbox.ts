// Reuse-or-create for the "default" sandbox behind optional sandbox_id.
//
// The binding is NEVER held in process memory: the default box is tagged with
// metadata.mcp_default at create time and REDISCOVERED via the API on every
// resolve. That makes it survive MCP-server restarts, agent context
// compaction, and the phantom-ping reaper deleting the row underneath us —
// the three ways a remembered id goes stale in practice.
//
// Frozen contract (inherited from the SDK): sandbox creation is NEVER retried
// and 429s are NEVER retried — a double-spawn is double-billing. The create is
// single-flighted so parallel first calls from one agent session cannot
// double-create; cross-process duplication is bounded by the tag re-check.

import type { Platinum, SandboxState } from '@platinum-dev/sdk';

export const DEFAULT_TAG = 'mcp_default';

/** States a default box can be reused from (running now, or resumable). */
const REUSABLE = new Set(['running', 'starting', 'resuming', 'restoring', 'unarchiving', 'stopped', 'archived']);

export interface ResolvedSandbox {
  id: string;
  /** True when this call created the sandbox (echoed to the agent as "(auto-created)"). */
  created: boolean;
}

export interface DefaultSandboxOpts {
  template?: string;
  autoStopMinutes?: number;
}

export class DefaultSandboxManager {
  private createInFlight: Promise<ResolvedSandbox> | null = null;

  constructor(private readonly client: Platinum, private readonly opts: DefaultSandboxOpts = {}) {}

  /** Find the tagged default box via the API (never from memory). */
  async find(): Promise<SandboxState | undefined> {
    const page = await this.client.sandboxes.list({ limit: 200 });
    const candidates = page.rows
      .filter((r) => (r.metadata as Record<string, unknown> | undefined)?.[DEFAULT_TAG] === true
        && REUSABLE.has(r.state))
      // Prefer a live box over a stopped one; newest first within a group.
      .sort((a, b) =>
        Number(REUSABLE.has(b.state) && b.state !== 'stopped' && b.state !== 'archived')
        - Number(REUSABLE.has(a.state) && a.state !== 'stopped' && a.state !== 'archived')
        || (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    return candidates[0];
  }

  /** Reuse the tagged default box, or create one (single-flighted, no retry). */
  async resolve(): Promise<ResolvedSandbox> {
    const existing = await this.find();
    if (existing) return { id: existing.id, created: false };

    // Single-flight: parallel first calls share one create. The promise is the
    // lock — it is set synchronously before any await so a concurrent resolve()
    // in the same tick still joins it.
    if (!this.createInFlight) {
      this.createInFlight = this.create().finally(() => { this.createInFlight = null; });
    }
    return this.createInFlight;
  }

  private async create(): Promise<ResolvedSandbox> {
    // Ephemeral type = bounded lifecycle (auto-stop, then archive, then
    // delete) so an orphaned default box self-cleans instead of billing
    // forever. Small shape: this box is for quick agent commands; the agent
    // can always sandbox_create a bigger one explicitly.
    const sbx = await this.client.sandboxes.create({
      template: this.opts.template ?? 'pt-base',
      type: 'ephemeral',
      cpu: 1,
      // pt-base enforces a 512 MB template minimum — 256 is rejected with a 400
      // (live-verified 2026-07-18).
      ram_mb: 512,
      disk_gb: 2,
      auto_stop_minutes: this.opts.autoStopMinutes ?? 15,
      metadata: { [DEFAULT_TAG]: true },
    }, { waitForRunning: true, waitTimeoutMs: 60_000 });
    return { id: sbx.id, created: true };
  }
}
