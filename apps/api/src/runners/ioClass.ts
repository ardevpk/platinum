// The disk allowance class a sandbox create asks its host for (host-agent
// vm_ratelimit.go, the sandbox.create payload's ioClass). A runner VM's disks
// get PT_VM_RUNNER_DISK_MULT times the host's per-sandbox disk limits: a CI
// job's checkout, dependency install and image build write in bursts the
// per-sandbox cap was not sized for.
//
// The metadata is the caller's, so it is never enough on its own, and nor is
// a runner_vms row: an org's members can list its runners' names while they
// are still being created (GET /v1/runners/vms). A create is a runner VM's
// only when the runner controller sent it in-process, naming the runner in
// the request's service metadata (compat/core/dispatch.ts internalRequest's
// `service`; an HTTP request cannot set it), that name matches the metadata's,
// and the controller recorded that runner first (runner_vms, state creating,
// sandbox_id still the placeholder; controller.ts startSpawn inserts it before
// it asks for the sandbox), in the same org.

import { and, eq } from 'drizzle-orm';
import { runnerVms } from './schema';
import { pendingId } from './vm';

export const RUNNER_IO_CLASS = 'runner';

/** The metadata key a runner VM's create carries its runner's name under (image.ts RUNNER_NAME_KEY). */
const RUNNER_NAME_META = 'runner_name';

type Reader = { select: (fields: any) => any };

/**
 * The runner a create was sent for by the runner controller, read from the
 * request's env, which only the in-process dispatcher fills (an HTTP
 * request's env is the Bun server). Null for every other create.
 */
export function runnerSpawnOf(c: { env?: unknown }): string | null {
  const s = (c.env as { __serviceMetadata?: { runner_name?: unknown } } | undefined)?.__serviceMetadata;
  const name = s && typeof s === 'object' ? s.runner_name : undefined;
  return typeof name === 'string' && name ? name : null;
}

/**
 * 'runner' when this create is one the runner controller is making for
 * `orgId` (`spawn`: runnerSpawnOf); otherwise null. One primary-key read,
 * only for a controller-sent create whose metadata names the same runner.
 */
export async function runnerIoClass(q: Reader, orgId: string, metadata: Record<string, unknown> | null | undefined,
  spawn: string | null): Promise<typeof RUNNER_IO_CLASS | null> {
  const name = metadata?.[RUNNER_NAME_META];
  if (typeof name !== 'string' || !name || name !== spawn) return null;
  const rows = await q.select({ orgId: runnerVms.orgId }).from(runnerVms)
    .where(and(eq(runnerVms.sandboxId, pendingId(name)), eq(runnerVms.orgId, orgId), eq(runnerVms.state, 'creating')))
    .limit(1);
  return rows.length ? RUNNER_IO_CLASS : null;
}
