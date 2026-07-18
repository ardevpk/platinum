// Reuse-or-create for the "default" sandbox behind optional sandbox_id.
//
// The binding is REDISCOVERED via the API, never trusted blindly: the default
// box is tagged with metadata.mcp_default at create time. A verified in-memory
// HINT keeps the hot path cheap — a single GET of the last-known id — and falls
// back to a full tagged scan whenever that GET misses (reaper deleted it,
// fresh process, box no longer usable). So it survives MCP-server restarts,
// agent context compaction, and the phantom-ping reaper deleting the row, while
// avoiding a 200-row list on every no-id tool call.
//
// Frozen contract (inherited from the SDK): sandbox creation is NEVER retried
// and 429s are NEVER retried — a double-spawn is double-billing. The create is
// single-flighted so parallel first calls from one agent session cannot
// double-create; cross-process duplication is bounded by the tag re-check.

import { NotFoundError, type Platinum, type SandboxState } from '@platinum-dev/sdk';

export const DEFAULT_TAG = 'mcp_default';

/** States a default box can be reused from (running now, or resumable). */
const REUSABLE = new Set(['running', 'starting', 'resuming', 'restoring', 'unarchiving', 'stopped', 'archived']);

/** Rank a reusable state: 0 = live/coming-up (preferred), 1 = dormant. */
const dormant = (state: string) => (state === 'stopped' || state === 'archived' ? 1 : 0);

const isDefault = (s: { metadata?: unknown }) =>
  (s.metadata as Record<string, unknown> | undefined)?.[DEFAULT_TAG] === true;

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
  /** Last-known default id — a hint, re-verified by GET on every use. */
  private hintId: string | null = null;

  constructor(private readonly client: Platinum, private readonly opts: DefaultSandboxOpts = {}) {}

  /** GET the hinted id and return it only if it's still a usable default box. */
  private async getIfUsable(id: string): Promise<SandboxState | undefined> {
    try {
      const s = await this.client.sandboxes.get(id);
      if (!s.deletedAt && REUSABLE.has(s.state) && isDefault(s)) return s;
      return undefined;
    } catch (e) {
      // 404 = reaped; any other error = fall back to a scan rather than trust the hint.
      if (e instanceof NotFoundError) return undefined;
      return undefined;
    }
  }

  /** Full tagged scan (the cold path / hint miss). Lists once, picks the best. */
  private async scan(): Promise<SandboxState | undefined> {
    const page = await this.client.sandboxes.list({ limit: 200 });
    const candidates = page.rows
      .filter((r) => isDefault(r) && REUSABLE.has(r.state))
      // live before dormant; newest first within a group.
      .sort((a, b) => dormant(a.state) - dormant(b.state)
        || (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    return candidates[0];
  }

  /** Find the tagged default box: verified hint first, then a full scan. */
  async find(): Promise<SandboxState | undefined> {
    if (this.hintId) {
      const hit = await this.getIfUsable(this.hintId);
      if (hit) return hit;
      this.hintId = null; // stale — fall through to a scan
    }
    const found = await this.scan();
    this.hintId = found?.id ?? null;
    return found;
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
    this.hintId = sbx.id; // seed the hint so the next call skips the scan
    return { id: sbx.id, created: true };
  }
}
