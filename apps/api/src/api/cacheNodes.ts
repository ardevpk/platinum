// Regional L2 CAS cache-node registry and machine enrollment.
//
// Security boundaries:
//   - cache nodes are NOT compute hosts and can never be scheduler candidates;
//   - ctok_ enrollment credentials are single-use and stored only as SHA-256;
//   - the returned pt_live_ credential is node-scoped and is accepted only by
//     cacheConfinement's register/heartbeat allow-list;
//   - that node credential is NOT the data-plane bearer used by compute hosts;
//   - no S3 credential, installer command containing a secret, or query-string
//     secret is produced by these routes.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { isIP } from 'node:net';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { apiKeys, cacheNodeBootstrapTokens, cacheNodes } from '../db/schema';
import { b32, sha256Hex } from '../crypto';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { audit } from '../audit';
import { authCacheKey, evict } from '../authCache';
import { clientIpFromHeaders } from '../rateLimit';
import { CACHE_GRANT_PURPOSE, cacheGrantPublicKeys } from '../cacheGrant';

const TOKEN_TTL_S = 24 * 60 * 60;
const TOKEN_MAX_TTL_S = 7 * 24 * 60 * 60;
// One explicit product ceiling shared with cache-agent's
// regionalcache.MaxSupportedCapacityBytes and the installer. This admits the
// current 7.68 TB class while rejecting impossible enrollment claims before a
// one-time token can be minted or consumed.
export const CACHE_NODE_MAX_CAPACITY_BYTES = 32_000_000_000_000;
export const CACHE_NODE_CAPACITY_SCHEMA = z.number().int().positive().max(CACHE_NODE_MAX_CAPACITY_BYTES);

// A plan-approval taken against a token that is about to expire strands a
// half-formatted disk: the box re-verifies the fingerprint and mkfs's, which
// can take longer than a token's last few minutes, and a dead credential
// mid-format is worse than refusing the approval up front and asking for a
// re-mint.
const MIN_PLAN_TTL_MS = 15 * 60 * 1000;

// The only shape a plan may address a disk by. `/dev/sdX` and `/dev/nvmeXnY`
// are not stable across reboots (see the contract's disk-preparation
// guards) — a plan naming one of those would silently point at a different
// physical disk after the box's next boot.
const DEVICE_BY_ID_RE = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:+-]+$/;
// The box writes this straight into an fstab LABEL= entry; a newline or `=`
// here is fstab injection on the box's own boot config.
const FILESYSTEM_LABEL_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Directory-mode plans (the "use existing storage" path — see the onboarding
// contract's addendum) address a subdirectory of an already-mounted
// filesystem instead of a disk. `mount`/`data_root` both get written into
// shell (`install -d`, a systemd drop-in) on the box, so the same
// no-surprises charset discipline as DEVICE_BY_ID_RE/FILESYSTEM_LABEL_RE
// applies: absolute, no whitespace. `..` is checked separately because a
// single regex for "absolute, no whitespace, no .. segment" is unreadable.
const ABSOLUTE_PATH_RE = /^\/[^\s]*$/;

function hasParentTraversal(p: string): boolean {
  return p.split('/').some((seg) => seg === '..');
}

// "Under the chosen mount" per the addendum. Root ('/') is deliberately
// permissive here — every absolute path is "under" it — because the
// meaningful refusal for root-adjacent paths is the exact-match blocklist
// below, not prefix matching.
function dataRootUnderMount(dataRoot: string, mount: string): boolean {
  const prefix = mount === '/' ? '/' : `${mount}/`;
  return dataRoot === mount || dataRoot.startsWith(prefix);
}

// A directory plan must be a DEDICATED subdirectory, never a mount point
// itself: pointing the cache root at a mount masks whatever else lands there
// and makes "is this disposable" ambiguous. Checked against both a static
// list of paths load-bearing for the box's own OS (independent of what the
// box happens to report) and, at approval time, every mount the box actually
// reported (see directoryPlanIssue below).
const DATA_ROOT_FORBIDDEN_EXACT = new Set([
  '/', '/boot', '/etc', '/home', '/var', '/usr', '/opt', '/mnt', '/dev', '/proc', '/sys', '/run', '/var/platinum',
]);

/**
 * Where the CP expects the pre-built cache-agent binary — the same layout
 * `/install/source.tar.gz` uses for host-agent/invm-agent: dropped at
 * `<repo root>/dist/` by deploy-bundle.sh, two levels above `apps/api`
 * (this process's cwd per the systemd unit).
 */
export function cacheAgentBinaryPath(): string {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  return path.join(repoRoot, 'dist', 'cache-agent');
}

/** Discovery-mode enrollment states, derived — never stored directly. */
export type PendingEnrollmentState = 'awaiting_inventory' | 'awaiting_plan' | 'installing' | 'failed';

export function pendingEnrollmentState(row: {
  inventory: unknown;
  plan: unknown;
  installFailed: boolean;
}): PendingEnrollmentState {
  // installFailed wins regardless of stage: a box can fail after a plan was
  // approved (mkfs refused a non-blank disk, TLS generation errored, …), and
  // the admin panel needs that surfaced over "installing" forever.
  if (row.installFailed) return 'failed';
  if (!row.inventory) return 'awaiting_inventory';
  if (!row.plan) return 'awaiting_plan';
  return 'installing';
}

/**
 * A plan's device fingerprint must be a device the box actually reported —
 * never anything the admin panel typed free-hand. Matches on ALL FOUR
 * identity fields (by-id, serial, wwn, size, model): a by-id match alone
 * would let a stale plan survive a disk swap that kept the same slot path.
 */
function inventoryHasPlanDevice(inventory: unknown, plan: {
  device_by_id: string; device_serial: string; device_wwn: string;
  device_size_bytes: number; device_model: string;
}): boolean {
  const devices = (inventory as any)?.devices;
  if (!Array.isArray(devices)) return false;
  return devices.some((d: any) =>
    d?.by_id === plan.device_by_id &&
    d?.serial === plan.device_serial &&
    d?.wwn === plan.device_wwn &&
    d?.size_bytes === plan.device_size_bytes &&
    d?.model === plan.device_model);
}

/**
 * Directory-mode approval-time checks that need the box's reported inventory
 * (the structural checks — absolute path, no `..`, under the chosen mount —
 * already ran in PlanBody's superRefine and don't need this). Mirrors the
 * pre-managed installer's local `validate_data_root` --allow-shared-
 * filesystem check (70% of available bytes) so the panel can never approve
 * something the box's own guard would then refuse.
 */
function directoryPlanIssue(
  body: { mount: string; data_root: string; capacity_bytes: number },
  inventory: unknown,
): 'mount_not_reported' | 'read_only_mount' | 'capacity_exceeds_available' | 'data_root_is_mount_point' | null {
  const filesystems = (inventory as any)?.filesystems;
  const list = Array.isArray(filesystems) ? filesystems : [];
  const fs = list.find((f: any) => f?.mount === body.mount);
  if (!fs) return 'mount_not_reported';
  if (fs.read_only) return 'read_only_mount';
  if (body.capacity_bytes > Math.floor(fs.avail_bytes * 0.7)) return 'capacity_exceeds_available';
  const isMountPoint = DATA_ROOT_FORBIDDEN_EXACT.has(body.data_root) || list.some((f: any) => f?.mount === body.data_root);
  if (isMountPoint) return 'data_root_is_mount_point';
  return null;
}

/**
 * A stolen enrollment token must never bind an attacker-controlled endpoint
 * into region topology (design decision #2 — hosts background-PUT encoded
 * CAS bytes to these endpoints). The endpoint an admin approves has to be
 * something the box itself already told the CP it can answer on: either a
 * reported NIC address, or the address the inventory POST actually arrived
 * from (unspoofable — see inventorySourceIp).
 */
function endpointReportedByBox(normalizedEndpoint: string, inventory: unknown, inventorySourceIp: string | null): boolean {
  let host: string;
  try { host = new URL(normalizedEndpoint).hostname.replace(/^\[|\]$/g, ''); }
  catch { return false; }
  if (inventorySourceIp && host === inventorySourceIp) return true;
  const addresses = (inventory as any)?.addresses;
  if (!Array.isArray(addresses)) return false;
  return addresses.some((a: any) => a?.address === host);
}

function requireAdmin(c: any) {
  const auth = c.get('auth') as AuthCtx | undefined;
  return auth?.role === 'admin' ? null : c.json({ error: 'super-admin only' }, 403);
}

/**
 * Canonicalise and validate the cache data endpoint operators pre-authorise.
 * HTTPS is valid everywhere. Plain HTTP is restricted to the local process:
 * RFC1918 and provider-private networks are still networks, where enrollment
 * identities and short-lived grants can be observed or modified. Credentials,
 * query and fragment are rejected because an endpoint is configuration, never
 * a secret container.
 */
export function normalizeCacheEndpoint(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('endpoint must be an absolute http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('endpoint must use http or https');
  if (u.username || u.password) throw new Error('endpoint must not contain credentials');
  if (u.search || u.hash) throw new Error('endpoint must not contain query parameters or a fragment');
  if (u.pathname !== '/' && u.pathname !== '') throw new Error('endpoint must not contain a path');
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const literalLoopback = (isIP(host) === 4 && host.startsWith('127.')) || (isIP(host) === 6 && host === '::1');
    if (!literalLoopback) {
      throw new Error('plain HTTP cache endpoints are allowed only on a literal loopback IP');
    }
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * Public verifier material pinned by a cache node during authenticated
 * enrollment. Production deliberately has no process-local fallback: if the
 * stable signing seed is absent or malformed, registration must remain
 * retryable and must not consume the one-time enrollment credential.
 */
export function cacheGrantEnrollmentIdentity(): {
  data_plane_grant_public_key: string;
  data_plane_grant_active_kid: string;
  data_plane_grant_public_keys: Array<{ kid: string; public_key: string }>;
  data_plane_grant_purpose: typeof CACHE_GRANT_PURPOSE;
} | null {
  const publicKeys = cacheGrantPublicKeys();
  const active = publicKeys[0];
  if (!active) return null;
  return {
    // The singular field is retained for an orderly agent rollout. New agents
    // pin the versioned keyring; old agents continue to pin the active key.
    data_plane_grant_public_key: active.public_key,
    data_plane_grant_active_kid: active.kid,
    data_plane_grant_public_keys: publicKeys,
    data_plane_grant_purpose: CACHE_GRANT_PURPOSE,
  };
}

/**
 * Enrollment records the operator's intended ready state, but it is not proof
 * that the cache service is reachable yet. Topology only admits ready nodes
 * with a fresh heartbeat, so a null heartbeat keeps a half-installed node out
 * of discovery until its agent completes the first real health report.
 */
export function cacheNodeEnrollmentReadiness(): {
  state: 'ready';
  lastHeartbeat: null;
} {
  return { state: 'ready', lastHeartbeat: null };
}

/**
 * Draining removes a node from new topology, but does not tear down requests
 * whose at-most-45-second grant was already issued. Disabled is the immediate
 * security/incident stop and must close the data plane on the next heartbeat.
 */
export function cacheNodeShouldServeData(state: string): boolean {
  return state === 'ready' || state === 'draining';
}

function nodeView(row: typeof cacheNodes.$inferSelect) {
  const age = row.lastHeartbeat ? Math.max(0, (Date.now() - row.lastHeartbeat.getTime()) / 1000) : null;
  return {
    id: row.id,
    label: row.label,
    region: row.region,
    endpoint: row.endpoint,
    state: row.state,
    capacity_bytes: row.capacityBytes,
    used_bytes: row.usedBytes,
    weight: row.weight,
    last_heartbeat: row.lastHeartbeat?.toISOString() ?? null,
    heartbeat_age_seconds: age === null ? null : Math.round(age),
    healthy: row.state === 'ready' && age !== null && age < 30,
    agent_version: row.agentVersion,
    metadata: row.metadata,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

// endpoint/capacity_bytes are OPTIONAL: omitting both mints a DISCOVERY token
// (the normal admin-panel flow — the box hasn't been chosen yet, so there is
// no topology to bind). Supplying both keeps the legacy behaviour byte-
// identical. One-without-the-other is refused below: a partial topology
// claim at mint time is a config error, not a mode selection.
const TokenBody = z.object({
  node_id: z.string().regex(/^cache_[A-Za-z0-9_-]{8,80}$/).optional(),
  label: z.string().trim().min(1).max(120),
  region: z.string().trim().min(1).max(64),
  endpoint: z.string().trim().min(1).max(512).optional(),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA.optional(),
  weight: z.number().int().min(1).max(10_000).default(100),
  ttl_seconds: z.number().int().min(60).max(TOKEN_MAX_TTL_S).default(TOKEN_TTL_S),
}).refine((b) => (b.endpoint === undefined) === (b.capacity_bytes === undefined), {
  message: 'endpoint and capacity_bytes must be supplied together, or both omitted to mint a discovery-mode token',
  path: ['endpoint'],
});

// The disk-preparation guards (see the onboarding contract) require the plan
// to address a device the way the box itself can address it stably, and to
// carry a filesystem label the box's own shell can interpolate safely.
const PlanDeviceBody = z.object({
  target_kind: z.literal('device'),
  device_by_id: z.string().trim().max(256).regex(DEVICE_BY_ID_RE, 'device must be addressed as /dev/disk/by-id/<...> — not a bare sdX/nvmeXnY'),
  device_serial: z.string().trim().min(1).max(256),
  device_wwn: z.string().trim().min(1).max(256),
  device_size_bytes: z.number().int().positive().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  device_model: z.string().trim().min(1).max(256),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  weight: z.number().int().min(1).max(10_000).default(100),
  filesystem_label: z.string().trim().regex(FILESYSTEM_LABEL_RE).optional(),
}).strict();

// "Use existing storage" (contract addendum): no mkfs, no mount, no fstab,
// no device fingerprint at all — a dedicated subdirectory under a filesystem
// the box already has mounted. mount/data_root get the same absolute-path,
// no-whitespace discipline as the device fields above; the `..`-segment and
// under-the-chosen-mount checks are structural (don't need the box's
// inventory) and live in superRefine below, next to where they're readable
// together. The mount-was-actually-reported / read-only / 70%-of-available /
// data-root-is-a-mount-point checks DO need the inventory and live in plan
// approval's transaction (directoryPlanIssue).
const PlanDirectoryBody = z.object({
  target_kind: z.literal('directory'),
  mount: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_RE, 'mount must be an absolute path'),
  data_root: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_RE, 'data_root must be an absolute path with no whitespace'),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  weight: z.number().int().min(1).max(10_000).default(100),
}).strict();

// target_kind defaults to 'device' when the admin panel (or an older caller)
// omits it entirely — see the route handler, which injects the default
// before parsing — so nothing already written against the pre-addendum
// device-only contract breaks. discriminatedUnion needs plain ZodObject
// members, so the data_root structural checks are a superRefine on the
// union rather than a .refine() on PlanDirectoryBody itself.
const PlanBody = z.discriminatedUnion('target_kind', [PlanDeviceBody, PlanDirectoryBody]).superRefine((body, ctx) => {
  if (body.target_kind !== 'directory') return;
  if (hasParentTraversal(body.data_root)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['data_root'], message: 'data_root must not contain a .. path segment' });
  }
  if (!dataRootUnderMount(body.data_root, body.mount)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['data_root'], message: 'data_root must be under the chosen mount' });
  }
});

const PatchBody = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  weight: z.number().int().min(1).max(10_000).optional(),
  state: z.enum(['ready', 'draining']).optional(),
}).strict();

const CACHE_NODE_STATIC_PATCH_FIELDS = new Set([
  'id', 'node_id', 'region', 'endpoint', 'capacity_bytes', 'used_bytes',
  'agent_version', 'metadata', 'last_heartbeat',
]);

export const cacheNodesAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  // Merged view: registered cache_nodes rows PLUS synthesized pending entries
  // from unused, unexpired bootstrap-token rows. One poll endpoint for the
  // whole lifecycle (discovery -> plan -> install -> registered) so the admin
  // panel's 5s poll never has to fan out to a second route to see a box that
  // hasn't registered yet.
  .get('/cache-nodes', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const now = new Date();
    const [registeredRows, pendingRows] = await Promise.all([
      db.select().from(cacheNodes).orderBy(desc(cacheNodes.createdAt)),
      db.select().from(cacheNodeBootstrapTokens).where(and(
        isNull(cacheNodeBootstrapTokens.usedAt),
        gt(cacheNodeBootstrapTokens.expiresAt, now),
      )).orderBy(desc(cacheNodeBootstrapTokens.createdAt)),
    ]);
    const registered = registeredRows.map((r) => ({ kind: 'registered' as const, ...nodeView(r) }));
    const pending = pendingRows.map((r) => ({
      kind: 'pending' as const,
      token_id: r.id,
      node_id: r.nodeId,
      label: r.label,
      region: r.region,
      endpoint: r.endpoint,
      capacity_bytes: r.capacityBytes,
      weight: r.weight,
      state: pendingEnrollmentState(r),
      install_stage: r.installStage,
      install_stage_at: r.installStageAt?.toISOString() ?? null,
      inventory: r.inventory,
      inventory_source_ip: r.inventorySourceIp,
      inventory_reported_at: r.inventoryReportedAt?.toISOString() ?? null,
      expires_at: r.expiresAt.toISOString(),
      created_at: r.createdAt.toISOString(),
    }));
    return c.json({ nodes: [...registered, ...pending] });
  })

  // Mint an enrollment token. The response intentionally returns no shell
  // command: callers feed token_returned_once to the installer over stdin or a
  // protected environment channel, never a URL, argv or process listing.
  //
  // DISCOVERY mode (endpoint/capacity_bytes both omitted) is the normal
  // admin-panel path: the operator hasn't picked a box yet, so there is no
  // topology to bind. The box's inventory + an admin's plan approval (see
  // POST .../plan below) fill endpoint/capacity in later. Supplying both up
  // front (PRECONFIGURED / legacy mode) keeps today's behaviour exactly.
  .post('/cache-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let body: z.infer<typeof TokenBody>;
    try { body = TokenBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const discovery = body.endpoint === undefined;
    let endpoint: string | null = null;
    if (!discovery) {
      try { endpoint = normalizeCacheEndpoint(body.endpoint!); }
      catch (e: any) { return c.json({ error: e.message }, 400); }
    }

    // Refuse before creating a live one-time credential when registration cannot
    // possibly finish. This keeps an operator from provisioning hardware only to
    // discover the missing signer at the final enrollment request.
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }
    // Same posture as the signer check above, one line down: refuse before
    // hardware is touched (an operator drives to a datacenter, paste-runs the
    // installer) rather than stranding a burned token on a CP that can't yet
    // serve the agent binary the box needs to enroll.
    if (!existsSync(cacheAgentBinaryPath())) {
      return c.json({ error: 'cache-agent binary not ready: dist/cache-agent missing on CP' }, 503);
    }

    const nodeId = body.node_id ?? `cache_${ulid()}`;
    const now = new Date();
    const id = `ctok_${ulid()}`;
    const plaintext = `ctok_${b32(24).toLowerCase()}`;
    const expiresAt = new Date(now.getTime() + body.ttl_seconds * 1000);
    const auth = c.get('auth');
    const tokenHash = await sha256Hex(plaintext);
    const conflict = await db.transaction(async (tx) => {
      // Two CP replicas can receive the same admin request concurrently. Lock
      // both identities before checking so the one-time-token invariant is a
      // database property of this mutation, not a best-effort preflight.
      // Discovery mode has no endpoint yet, so there is nothing to lock or
      // probe on that axis — those two steps move to plan approval instead.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-enroll:${nodeId}`}))`);
      if (!discovery) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-endpoint:${endpoint}`}))`);
      }
      const [existingNode] = await tx.select().from(cacheNodes).where(eq(cacheNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled') {
        return `cache node ${nodeId} already exists and must be disabled before re-enrollment`;
      }
      if (!discovery) {
        const [endpointOwner] = await tx.select({ id: cacheNodes.id }).from(cacheNodes)
          .where(and(eq(cacheNodes.endpoint, endpoint!), ne(cacheNodes.id, nodeId))).limit(1);
        if (endpointOwner) return `endpoint is already owned by ${endpointOwner.id}`;
      }
      const [pendingNode] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.nodeId, nodeId), isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingNode) return `cache node ${nodeId} already has an unused enrollment token`;
      if (!discovery) {
        const [pendingEndpoint] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
          .where(and(eq(cacheNodeBootstrapTokens.endpoint, endpoint!), ne(cacheNodeBootstrapTokens.nodeId, nodeId),
            isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
        if (pendingEndpoint) return 'endpoint already has an unused enrollment token';
      }
      await tx.insert(cacheNodeBootstrapTokens).values({
        id, tokenHash, nodeId, label: body.label, region: body.region,
        endpoint: discovery ? null : endpoint,
        capacityBytes: discovery ? null : body.capacity_bytes,
        weight: body.weight,
        createdBy: auth.userId ?? 'admin-token', expiresAt,
      });
      return null;
    });
    if (conflict) return c.json({ error: conflict }, 409);
    await audit(c, 'cache_node.bootstrap_token_created', {
      sync: true, resourceType: 'cache_node', resourceId: nodeId,
      metadata: {
        token_id: id, region: body.region, mode: discovery ? 'discovery' : 'preconfigured',
        expires_at: expiresAt.toISOString(),
        ...(discovery ? {} : { endpoint, capacity_bytes: body.capacity_bytes, weight: body.weight }),
      },
    });
    const apiUrl = process.env.PT_PUBLIC_API_URL ?? `https://${c.req.header('host') ?? 'api.platinum.dev'}`;
    // Temp file, not process substitution: /dev/fd/N from `bash <(curl …)`
    // does not reliably survive `sudo`. The token travels only on stdin —
    // never argv, never an env file, never shell history.
    const installCommand = [
      `curl -fsSLo /tmp/pt-cache-install.sh ${apiUrl}/install-cache-node.sh`,
      `read -rsp 'Paste enrollment token: ' PT_TOK; echo`,
      `printf '%s' "$PT_TOK" | sudo bash /tmp/pt-cache-install.sh \\`,
      `  --control-plane ${apiUrl} --node ${nodeId} --enroll --token-stdin`,
      `unset PT_TOK`,
    ].join('\n');
    return c.json({
      id,
      node_id: nodeId,
      expires_at: expiresAt.toISOString(),
      token_returned_once: plaintext,
      mode: discovery ? 'discovery' as const : 'preconfigured' as const,
      install_command: installCommand,
      enrollment: {
        method: 'POST',
        path: '/internal/cache-nodes/register',
        transport: 'Authorization: Bearer (installer reads token from stdin or a protected environment file; never URL/argv)',
      },
    }, 201);
  })

  // Bind topology to a token: the ONLY place endpoint/capacity_bytes are set
  // for a discovery-mode enrollment, and an audited admin action (design
  // decision #2 — never self-reported by the node at register time). Moves
  // the advisory locks and all four uniqueness probes from mint here, because
  // topology isn't known until now.
  .post('/cache-nodes/enrollments/:tokenId/plan', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const tokenId = c.req.param('tokenId');
    let body: z.infer<typeof PlanBody>;
    try {
      const raw = await c.req.json();
      // target_kind defaults to 'device' when absent — see PlanBody's
      // comment. Anyone (UI or otherwise) still posting the pre-addendum,
      // device-only shape keeps working with no client change required.
      const withDefaultKind = (raw && typeof raw === 'object' && !Array.isArray(raw) && !('target_kind' in raw))
        ? { ...raw, target_kind: 'device' }
        : raw;
      body = PlanBody.parse(withDefaultKind);
    } catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let endpoint: string;
    try { endpoint = normalizeCacheEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const auth = c.get('auth');
    const now = new Date();

    type PlanOutcome =
      | { kind: 'not_found' }
      | { kind: 'used' }
      | { kind: 'expired' }
      | { kind: 'expiring_soon' }
      | { kind: 'already_planned' }
      | { kind: 'no_inventory' }
      | { kind: 'device_not_in_inventory' }
      | { kind: 'endpoint_not_reported' }
      | { kind: 'mount_not_reported' }
      | { kind: 'read_only_mount' }
      | { kind: 'capacity_exceeds_available' }
      | { kind: 'data_root_is_mount_point' }
      | { kind: 'conflict'; message: string }
      | { kind: 'ok'; nodeId: string; row: typeof cacheNodeBootstrapTokens.$inferSelect };

    const outcome: PlanOutcome = await db.transaction(async (tx): Promise<PlanOutcome> => {
      const [tokenRow] = await tx.select().from(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.id, tokenId)).limit(1);
      if (!tokenRow) return { kind: 'not_found' };
      const nodeId = tokenRow.nodeId;

      // Same two locks, same fixed order (node then endpoint), that the
      // legacy mint path used to take up front — moved here because topology
      // isn't decided until now.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-enroll:${nodeId}`}))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-endpoint:${endpoint}`}))`);

      if (tokenRow.usedAt) return { kind: 'used' };
      if (tokenRow.expiresAt.getTime() <= now.getTime()) return { kind: 'expired' };
      if (tokenRow.expiresAt.getTime() - now.getTime() < MIN_PLAN_TTL_MS) return { kind: 'expiring_soon' };
      if (tokenRow.plan) return { kind: 'already_planned' };
      if (!tokenRow.inventory) return { kind: 'no_inventory' };
      if (body.target_kind === 'device' && !inventoryHasPlanDevice(tokenRow.inventory, body)) {
        return { kind: 'device_not_in_inventory' };
      }
      if (!endpointReportedByBox(endpoint, tokenRow.inventory, tokenRow.inventorySourceIp)) return { kind: 'endpoint_not_reported' };
      if (body.target_kind === 'directory') {
        const issue = directoryPlanIssue(body, tokenRow.inventory);
        if (issue) return { kind: issue };
      }

      // The four probes moved verbatim from the mint path's legacy branch
      // above. `pendingNode` excludes THIS row by id: at mint time the row
      // being inserted didn't exist yet, so there was nothing to exclude;
      // here it already does (it's the very token being approved) and would
      // otherwise always match itself. `pendingEndpoint` needs no such
      // exclusion — it already only matches OTHER nodes' tokens.
      const [existingNode] = await tx.select().from(cacheNodes).where(eq(cacheNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled') {
        return { kind: 'conflict', message: `cache node ${nodeId} already exists and must be disabled before re-enrollment` };
      }
      const [endpointOwner] = await tx.select({ id: cacheNodes.id }).from(cacheNodes)
        .where(and(eq(cacheNodes.endpoint, endpoint), ne(cacheNodes.id, nodeId))).limit(1);
      if (endpointOwner) return { kind: 'conflict', message: `endpoint is already owned by ${endpointOwner.id}` };
      const [pendingNode] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.nodeId, nodeId), isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, now), ne(cacheNodeBootstrapTokens.id, tokenId))).limit(1);
      if (pendingNode) return { kind: 'conflict', message: `cache node ${nodeId} already has another unused enrollment token` };
      const [pendingEndpoint] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.endpoint, endpoint), ne(cacheNodeBootstrapTokens.nodeId, nodeId),
          isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingEndpoint) return { kind: 'conflict', message: 'endpoint already has an unused enrollment token' };

      const plan = body.target_kind === 'directory'
        ? {
            target_kind: 'directory' as const,
            mount: body.mount,
            data_root: body.data_root,
          }
        : {
            target_kind: 'device' as const,
            device_by_id: body.device_by_id,
            device_serial: body.device_serial,
            device_wwn: body.device_wwn,
            device_size_bytes: body.device_size_bytes,
            device_model: body.device_model,
            ...(body.filesystem_label ? { filesystem_label: body.filesystem_label } : {}),
          };
      // Single-approval guard as a database property, not just the checks
      // above: plan IS NULL AND used_at IS NULL AND expires_at > now() all
      // re-asserted in the WHERE, atomically with the write. The advisory
      // lock already serializes concurrent approvals of the SAME node, so
      // this is defense in depth — same belt-and-suspenders shape as
      // /register's claim UPDATE below.
      const [updated] = await tx.update(cacheNodeBootstrapTokens).set({
        endpoint, capacityBytes: body.capacity_bytes, weight: body.weight,
        plan, planApprovedAt: now, planApprovedBy: auth.userId ?? 'admin-token',
      }).where(and(
        eq(cacheNodeBootstrapTokens.id, tokenId),
        isNull(cacheNodeBootstrapTokens.plan),
        isNull(cacheNodeBootstrapTokens.usedAt),
        gt(cacheNodeBootstrapTokens.expiresAt, now),
      )).returning();
      if (!updated) return { kind: 'already_planned' };
      return { kind: 'ok', nodeId, row: updated };
    });

    switch (outcome.kind) {
      case 'not_found': return c.json({ error: 'enrollment token not found' }, 404);
      case 'used': return c.json({ error: 'enrollment token was already used' }, 409);
      case 'expired': return c.json({ error: 'enrollment token has expired' }, 409);
      case 'expiring_soon': return c.json({ error: 'enrollment token expires too soon to safely prepare a disk — re-mint' }, 400);
      case 'already_planned': return c.json({ error: 'enrollment plan already approved' }, 409);
      case 'no_inventory': return c.json({ error: 'no inventory reported yet — wait for the box to report disks and NICs' }, 400);
      case 'device_not_in_inventory': return c.json({ error: 'the selected device is not present in the reported inventory' }, 400);
      case 'endpoint_not_reported': return c.json({ error: 'endpoint must match a reported NIC address or the address the inventory was sent from' }, 400);
      case 'mount_not_reported': return c.json({ error: 'the selected mount is not present in the reported filesystems' }, 400);
      case 'read_only_mount': return c.json({ error: 'the selected filesystem is read-only' }, 400);
      case 'capacity_exceeds_available': return c.json({ error: 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem' }, 400);
      case 'data_root_is_mount_point': return c.json({ error: 'data_root must be a dedicated subdirectory, not a mount point' }, 400);
      case 'conflict': return c.json({ error: outcome.message }, 409);
    }

    await audit(c, 'cache_node.enrollment_plan_approved', {
      sync: true, resourceType: 'cache_node', resourceId: outcome.nodeId,
      metadata: {
        token_id: tokenId, endpoint, capacity_bytes: body.capacity_bytes, weight: body.weight,
        target_kind: body.target_kind,
        ...(body.target_kind === 'directory'
          ? { mount: body.mount, data_root: body.data_root }
          : { device_by_id: body.device_by_id, device_serial: body.device_serial }),
      },
    });
    return c.json({
      ok: true,
      id: tokenId,
      node_id: outcome.nodeId,
      endpoint,
      capacity_bytes: body.capacity_bytes,
      weight: body.weight,
      plan: outcome.row.plan,
      plan_approved_at: outcome.row.planApprovedAt!.toISOString(),
    });
  })

  .get('/cache-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select({
      id: cacheNodeBootstrapTokens.id,
      nodeId: cacheNodeBootstrapTokens.nodeId,
      label: cacheNodeBootstrapTokens.label,
      region: cacheNodeBootstrapTokens.region,
      endpoint: cacheNodeBootstrapTokens.endpoint,
      capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
      weight: cacheNodeBootstrapTokens.weight,
      createdBy: cacheNodeBootstrapTokens.createdBy,
      expiresAt: cacheNodeBootstrapTokens.expiresAt,
      usedAt: cacheNodeBootstrapTokens.usedAt,
      usedByCacheNodeId: cacheNodeBootstrapTokens.usedByCacheNodeId,
      createdAt: cacheNodeBootstrapTokens.createdAt,
    }).from(cacheNodeBootstrapTokens).orderBy(desc(cacheNodeBootstrapTokens.createdAt)).limit(100);
    return c.json(rows.map((r) => ({
      id: r.id, node_id: r.nodeId, label: r.label, region: r.region, endpoint: r.endpoint,
      capacity_bytes: r.capacityBytes, weight: r.weight, created_by: r.createdBy,
      expires_at: r.expiresAt.toISOString(), used_at: r.usedAt?.toISOString() ?? null,
      used_by_cache_node_id: r.usedByCacheNodeId, created_at: r.createdAt.toISOString(),
    })));
  })

  .delete('/cache-nodes/bootstrap-tokens/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [row] = await db.delete(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.id, id))
      .returning({ id: cacheNodeBootstrapTokens.id, nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'token not found' }, 404);
    await audit(c, 'cache_node.bootstrap_token_deleted', { sync: true, resourceType: 'cache_node', resourceId: row.nodeId, metadata: { token_id: id } });
    return c.json({ ok: true });
  })

  .patch('/cache-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let rawBody: unknown;
    try { rawBody = await c.req.json(); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: String(e) }, 400); }
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      const forbidden = Object.keys(rawBody as Record<string, unknown>)
        .filter((field) => CACHE_NODE_STATIC_PATCH_FIELDS.has(field));
      if (forbidden.length) {
        return c.json({
          error: 'cache node identity is immutable after enrollment',
          detail: 'disable this node, then create a new bootstrap token and re-enroll a replacement to change region, endpoint, capacity, or other agent identity',
          forbidden_fields: forbidden,
        }, 400);
      }
    }
    let body: z.infer<typeof PatchBody>;
    try { body = PatchBody.parse(rawBody); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    if (!Object.keys(body).length) return c.json({ error: 'no fields to update' }, 400);
    const id = c.req.param('id');
    const [current] = await db.select().from(cacheNodes).where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node not found' }, 404);
    if (current.state === 'disabled') {
      return c.json({ error: 'a disabled node has revoked credentials; mint a new enrollment token instead' }, 409);
    }
    const updates: Partial<typeof cacheNodes.$inferInsert> = { updatedAt: new Date() };
    if (body.label !== undefined) updates.label = body.label;
    if (body.weight !== undefined) updates.weight = body.weight;
    if (body.state !== undefined) updates.state = body.state;
    try {
      const [row] = await db.update(cacheNodes).set(updates).where(eq(cacheNodes.id, id)).returning();
      await audit(c, 'cache_node.updated', { sync: true, resourceType: 'cache_node', resourceId: id,
        metadata: { fields: Object.keys(body) } });
      return c.json(nodeView(row));
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'endpoint already registered' }, 409);
      throw e;
    }
  })

  // Disable is credential revocation, not only a UI flag. Revocation and
  // state transition commit atomically; cache entries are evicted afterwards.
  .post('/cache-nodes/:id/disable', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.update(cacheNodes).set({ state: 'disabled', weight: 1, updatedAt: new Date() })
        .where(eq(cacheNodes.id, id)).returning({ id: cacheNodes.id });
      if (!node) return null;
      const keys = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.cacheNodeId, id), isNull(apiKeys.revokedAt),
      )).returning({ prefix: apiKeys.prefix });
      return keys.map((k) => k.prefix);
    });
    if (!outcome) return c.json({ error: 'cache node not found' }, 404);
    for (const prefix of outcome) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'cache_node.disabled', { sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.length } });
    return c.json({ ok: true, id, state: 'disabled', revoked_api_keys: outcome.length });
  })

  .delete('/cache-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.delete(cacheNodes).where(eq(cacheNodes.id, id)).returning({ id: cacheNodes.id });
      if (!node) return null;
      const keys = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.cacheNodeId, id), isNull(apiKeys.revokedAt),
      )).returning({ prefix: apiKeys.prefix });
      await tx.delete(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.nodeId, id));
      return keys.map((k) => k.prefix);
    });
    if (!outcome) return c.json({ error: 'cache node not found' }, 404);
    for (const prefix of outcome) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'cache_node.deleted', { sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.length } });
    return c.json({ ok: true, id, revoked_api_keys: outcome.length });
  });

const RegisterBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  storage_kind: z.enum(['hdd', 'sata-ssd', 'nvme', 'network']).optional(),
  filesystem: z.string().trim().max(64).optional(),
  // SHA-256 of the node's self-signed cert's SubjectPublicKeyInfo, hex-
  // encoded (lowercase, 64 chars). Optional so legacy/pre-TLS agents keep
  // registering; the host side (cacheTopology's per-endpoint `pin`) rejects
  // any endpoint with a missing, empty or malformed pin at parse time rather
  // than falling open to unverified TLS — the enforcement lives there, not
  // here. The CP's only job is to store exactly what was reported.
  spki_pin_sha256: z.string().trim().regex(/^[0-9a-f]{64}$/i).optional(),
}).strict();

// This renders in a @ts-nocheck admin app — don't trust it to be defensive.
// Strict object, tight length caps, and hard caps on array length so one
// malformed inventory POST cannot balloon a jsonb column or the admin panel.
const InventoryDeviceSchema = z.object({
  name: z.string().trim().min(1).max(256),
  // Deliberately allowed to be empty. A disk with no /dev/disk/by-id symlink
  // (virtio without a serial, some RAID logical volumes) reports '' here, and
  // requiring a value would 400 the WHOLE inventory over one unaddressable
  // device — the box would sit at awaiting_inventory forever with nothing in
  // the panel to explain why. It is reported so the panel can render it
  // blocked as "no stable serial"; it can never be selected, because a plan's
  // device_by_id must match DEVICE_BY_ID_RE and '' cannot.
  by_id: z.string().trim().max(256),
  serial: z.string().trim().max(256).optional(),
  wwn: z.string().trim().max(256).optional(),
  model: z.string().trim().max(256).optional(),
  size_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  rotational: z.boolean().optional(),
  fstype: z.string().trim().max(256).optional(),
  partition_table: z.string().trim().max(256).optional(),
  mounted_at: z.string().trim().max(256).optional(),
  holders: z.array(z.string().trim().max(256)).max(32).optional(),
  removable: z.boolean().optional(),
  is_os_disk: z.boolean().optional(),
}).strict();

const InventoryAddressSchema = z.object({
  iface: z.string().trim().min(1).max(256),
  address: z.string().trim().min(1).max(256),
  family: z.enum(['inet', 'inet6']),
  private: z.boolean().optional(),
}).strict();

// The "use existing storage" path (contract addendum): real mounted
// filesystems the box reported, so a directory-mode plan can be checked
// against actual free space instead of trusting whatever the admin panel
// typed. Optional on InventoryBody so an older installer that predates this
// field still validates — it just can't offer directory mode until it
// upgrades.
const InventoryFilesystemSchema = z.object({
  mount: z.string().trim().min(1).max(256),
  fstype: z.string().trim().max(256),
  size_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  avail_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  is_root: z.boolean(),
  read_only: z.boolean(),
}).strict();

const InventoryBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  os: z.string().trim().max(256),
  kernel: z.string().trim().max(256),
  ram_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  devices: z.array(InventoryDeviceSchema).max(64),
  addresses: z.array(InventoryAddressSchema).max(32),
  filesystems: z.array(InventoryFilesystemSchema).max(32).optional(),
}).strict();

const StageBody = z.object({
  stage: z.string().trim().min(1).max(200),
  failed: z.boolean().optional(),
  detail: z.string().trim().max(500).optional(),
}).strict();

// Memoized by (path, mtime) so a busy enrollment window doesn't re-hash a
// multi-MB binary on every poll — only the first request after the binary
// actually changes (a redeploy) pays for the read.
let cachedAgentBinarySha256: { path: string; mtimeMs: number; sha256: string } | null = null;
async function agentBinarySha256(binPath: string, mtimeMs: number): Promise<string> {
  if (cachedAgentBinarySha256 && cachedAgentBinarySha256.path === binPath && cachedAgentBinarySha256.mtimeMs === mtimeMs) {
    return cachedAgentBinarySha256.sha256;
  }
  const buf = await Bun.file(binPath).arrayBuffer();
  const sha256 = createHash('sha256').update(Buffer.from(buf)).digest('hex');
  cachedAgentBinarySha256 = { path: binPath, mtimeMs, sha256 };
  return sha256;
}

const HeartbeatBody = z.object({
  used_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES),
  object_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  hit_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  miss_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  eviction_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  error_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filesystem_available_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  physical_reserved_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES).optional(),
  disk_healthy: z.boolean().optional(),
  last_disk_error: z.string().max(500).optional(),
  agent_version: z.string().trim().min(1).max(120).optional(),
});

export const cacheNodesInternalRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/register', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof RegisterBody>;
    try { body = RegisterBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let attestedEndpoint: string;
    try { attestedEndpoint = normalizeCacheEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }

    // Resolve the verifier before claiming the ctok or minting a node key. In
    // production cacheGrantPublicKey() returns null when the stable signing
    // seed is absent, and throws when it is malformed. Both cases fail closed
    // while leaving the one-time credential unused so enrollment can be
    // retried after configuration is repaired.
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }

    const nodeKeyId = `key_${ulid()}`;
    const pub = b32(8).toLowerCase();
    const plaintext = `pt_live_${pub}_${b32(32).toLowerCase()}`;
    const prefix = `pt_live_${pub}`;
    const orgId = await getAdminOrgId();
    try {
      const outcome = await db.transaction(async (tx) => {
        // Inspect the immutable enrollment claim before consuming it. The
        // subsequent UPDATE repeats the endpoint/capacity predicates, so two
        // CP replicas cannot race a mismatched installation into the registry.
        const [configured] = await tx.select({
          endpoint: cacheNodeBootstrapTokens.endpoint,
          capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
        }).from(cacheNodeBootstrapTokens).where(and(
          eq(cacheNodeBootstrapTokens.id, tokenId),
          eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
          isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, new Date()),
        )).limit(1);
        if (!configured) return { kind: 'unavailable' as const };
        // Discovery-mode tokens have no topology until an admin approves a
        // plan (POST .../plan). Registering before that happened is a
        // distinct, clearer failure than the topology-mismatch case below —
        // without this branch it falls into that check and reports
        // `expected_endpoint: null`, which reads like a CP bug rather than
        // "wait for an admin to pick a disk".
        if (configured.endpoint === null || configured.capacityBytes === null) {
          return { kind: 'plan-not-approved' as const };
        }
        if (configured.endpoint !== attestedEndpoint || configured.capacityBytes !== body.capacity_bytes) {
          return {
            kind: 'topology-mismatch' as const,
            expectedEndpoint: configured.endpoint,
            expectedCapacityBytes: configured.capacityBytes,
          };
        }
        const [claim] = await tx.update(cacheNodeBootstrapTokens).set({
          usedAt: new Date(), usedByCacheNodeId: auth.cacheNodeId!,
        }).where(and(
          eq(cacheNodeBootstrapTokens.id, tokenId),
          eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
          eq(cacheNodeBootstrapTokens.endpoint, attestedEndpoint),
          eq(cacheNodeBootstrapTokens.capacityBytes, body.capacity_bytes),
          isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, new Date()),
        )).returning();
        if (!claim) return { kind: 'unavailable' as const };
        const metadata = {
          ...(body.storage_kind ? { storage_kind: body.storage_kind } : {}),
          ...(body.filesystem ? { filesystem: body.filesystem } : {}),
          // Consumed by cacheTopology.ts to fill the per-endpoint `pin` the
          // heartbeat ships in regionalCacheConfig — the host side rejects
          // an endpoint with no pin at parse rather than trusting unverified
          // TLS. Lowercased so a case-varying agent can't fork the pin into
          // two "different" values across re-registrations of the same node.
          ...(body.spki_pin_sha256 ? { spkiPin: body.spki_pin_sha256.toLowerCase() } : {}),
        };
        // claim.endpoint/capacityBytes are typed nullable at the table level
        // (discovery-mode tokens start that way), but the UPDATE above only
        // ever matches a row via `eq(endpoint, attestedEndpoint)` — a string
        // — so any row it returns is structurally guaranteed non-null here.
        const [node] = await tx.insert(cacheNodes).values({
          id: claim.nodeId, label: claim.label, region: claim.region, endpoint: claim.endpoint!,
          ...cacheNodeEnrollmentReadiness(),
          capacityBytes: claim.capacityBytes!, usedBytes: 0, weight: claim.weight,
          agentVersion: body.agent_version, metadata,
        }).onConflictDoUpdate({
          target: cacheNodes.id,
          set: {
            label: claim.label, region: claim.region, endpoint: claim.endpoint!,
            ...cacheNodeEnrollmentReadiness(),
            capacityBytes: claim.capacityBytes!, usedBytes: 0, weight: claim.weight,
            agentVersion: body.agent_version, metadata, updatedAt: new Date(),
          },
        }).returning();
        await tx.insert(apiKeys).values({
          id: nodeKeyId, orgId, userId: null, prefix, hash: await sha256Hex(plaintext),
          scopes: ['cache:*'], name: `cache:${claim.nodeId}`, cacheNodeId: claim.nodeId,
        });
        return { kind: 'registered' as const, node };
      });
      if (outcome.kind === 'unavailable') return c.json({ error: 'enrollment token was already used or expired' }, 409);
      if (outcome.kind === 'plan-not-approved') {
        return c.json({
          error: 'enrollment plan not yet approved',
          detail: 'an admin must choose a disk and endpoint for this token in the admin panel before the box can register',
        }, 409);
      }
      if (outcome.kind === 'topology-mismatch') {
        return c.json({
          error: 'cache node topology does not match enrollment token',
          detail: 'the installer listener endpoint and capacity must exactly match the bootstrap token; mint a replacement token if the intended topology changed',
          expected_endpoint: outcome.expectedEndpoint,
          expected_capacity_bytes: outcome.expectedCapacityBytes,
        }, 409);
      }
      const registered = outcome.node;
      await audit(c, 'cache_node.registered', { sync: true, resourceType: 'cache_node', resourceId: registered.id,
        metadata: { region: registered.region, endpoint: registered.endpoint, capacity_bytes: registered.capacityBytes } });
      return c.json({
        node: nodeView(registered),
        control_plane_api_key_returned_once: plaintext,
        credential_use: 'CP registration and heartbeat only; never expose this key on the cache data endpoint or copy it to compute hosts',
        ...grantIdentity,
      }, 201);
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'cache endpoint or node credential already registered' }, 409);
      throw e;
    }
  })

  // Disk/NIC inventory the installer probes read-only right after the token
  // is pasted. Authenticated by the SAME ctok used for /register — it does
  // NOT consume the token, so the box can re-post (retry, or re-probe after
  // swapping a disk) any number of times before an admin approves a plan.
  .post('/enrollment/inventory', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof InventoryBody>;
    try { body = InventoryBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    // Unspoofable TCP peer, stamped by Bun.serve at the request entry — see
    // rateLimit.ts. The admin panel shows this next to the reported NICs; a
    // forged inventory body is an admin-steering channel and this is the one
    // part of it the box cannot lie about.
    const sourceIp = clientIpFromHeaders(c.req.raw.headers);
    const now = new Date();
    const [row] = await db.update(cacheNodeBootstrapTokens).set({
      inventory: body,
      inventoryReportedAt: now,
      inventorySourceIp: sourceIp,
      // A re-post voids any plan an admin already approved: the plan is
      // pinned to a fingerprint (by-id/serial/wwn/size/model) taken from the
      // PREVIOUS inventory, and applying it against different hardware is
      // exactly the class of bug the disk-preparation guards exist to make
      // impossible. Forcing a fresh approval is cheap; a silently stale plan
      // is not.
      plan: null, planApprovedAt: null, planApprovedBy: null,
    }).where(and(
      eq(cacheNodeBootstrapTokens.id, tokenId),
      eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
      isNull(cacheNodeBootstrapTokens.usedAt),
      gt(cacheNodeBootstrapTokens.expiresAt, now),
    )).returning({ nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    await audit(c, 'cache_node.enrollment_inventory_reported', {
      sync: true, resourceType: 'cache_node', resourceId: row.nodeId,
      metadata: { token_id: tokenId, device_count: body.devices.length, address_count: body.addresses.length, source_ip: sourceIp },
    });
    return c.json({ ok: true });
  })

  // Polled by the box's oneshot while it waits for an admin to pick a disk.
  // NEVER any secret in this response: it is reachable, repeatedly, by a
  // bearer that lives on disk on an unattended box before that box has even
  // finished being provisioned.
  .get('/enrollment/plan', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    const [row] = await db.select({
      nodeId: cacheNodeBootstrapTokens.nodeId,
      region: cacheNodeBootstrapTokens.region,
      endpoint: cacheNodeBootstrapTokens.endpoint,
      capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
      plan: cacheNodeBootstrapTokens.plan,
      expiresAt: cacheNodeBootstrapTokens.expiresAt,
      usedAt: cacheNodeBootstrapTokens.usedAt,
    }).from(cacheNodeBootstrapTokens).where(and(
      eq(cacheNodeBootstrapTokens.id, tokenId),
      eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
    )).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
      return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    }
    if (!row.plan || row.endpoint === null || row.capacityBytes === null) {
      return c.json({ status: 'awaiting_plan' as const });
    }
    return c.json({
      status: 'approved' as const,
      plan: row.plan,
      endpoint: row.endpoint,
      capacity_bytes: row.capacityBytes,
      node_id: row.nodeId,
      region: row.region,
      expires_at: row.expiresAt.toISOString(),
    });
  })

  // High-frequency machine channel — see the EXEMPT entry in
  // audit-coverage.test.ts, same reasoning as the heartbeat exemption.
  .post('/enrollment/stage', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof StageBody>;
    try { body = StageBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const [row] = await db.update(cacheNodeBootstrapTokens).set({
      installStage: body.detail ? `${body.stage}: ${body.detail}` : body.stage,
      installStageAt: new Date(),
      ...(body.failed ? { installFailed: true } : {}),
    }).where(and(
      eq(cacheNodeBootstrapTokens.id, tokenId),
      eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
      isNull(cacheNodeBootstrapTokens.usedAt),
    )).returning({ nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    return c.json({ ok: true });
  })

  // The pre-built cache-agent binary, ctok-gated so it's never a public
  // download. 503s exactly like /install/source.tar.gz when dist/cache-agent
  // is missing — the mint route already refuses to hand out a token in that
  // state, but a long-lived discovery token could still outlive a CP that
  // temporarily lost its dist/ directory (redeploy mid-window), so this path
  // re-checks rather than trusting the mint-time gate.
  .get('/enrollment/agent-binary', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    const binPath = cacheAgentBinaryPath();
    const file = Bun.file(binPath);
    if (!(await file.exists())) {
      return c.json({ error: 'cache-agent binary not ready: dist/cache-agent missing on CP' }, 503);
    }
    const sha256 = await agentBinarySha256(binPath, file.lastModified);
    return new Response(file, {
      headers: {
        'content-type': 'application/octet-stream',
        'x-platinum-agent-sha256': sha256,
      },
    });
  })

  .post('/:id/heartbeat', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (auth?.role !== 'cache' || !auth.cacheNodeId || auth.cacheNodeId !== id || auth.apiKeyId?.startsWith('bootstrap-cache:')) {
      return c.json({ error: 'cache credential not authorized for this node' }, 403);
    }
    let body: z.infer<typeof HeartbeatBody>;
    try { body = HeartbeatBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }
    const [current] = await db.select({ capacityBytes: cacheNodes.capacityBytes }).from(cacheNodes)
      .where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node is not registered' }, 404);
    if (body.used_bytes > current.capacityBytes) {
      return c.json({ error: 'used_bytes cannot exceed the node capacity_bytes' }, 400);
    }
    const metadata = {
      ...(body.object_count !== undefined ? { object_count: body.object_count } : {}),
      ...(body.hit_count !== undefined ? { hit_count: body.hit_count } : {}),
      ...(body.miss_count !== undefined ? { miss_count: body.miss_count } : {}),
      ...(body.eviction_count !== undefined ? { eviction_count: body.eviction_count } : {}),
      ...(body.error_count !== undefined ? { error_count: body.error_count } : {}),
      ...(body.filesystem_available_bytes !== undefined ? { filesystem_available_bytes: body.filesystem_available_bytes } : {}),
      ...(body.physical_reserved_bytes !== undefined ? { physical_reserved_bytes: body.physical_reserved_bytes } : {}),
      ...(body.disk_healthy !== undefined ? { disk_healthy: body.disk_healthy } : {}),
      ...(body.last_disk_error !== undefined ? { last_disk_error: body.last_disk_error } : {}),
    };
    const [row] = await db.update(cacheNodes).set({
      usedBytes: body.used_bytes,
      lastHeartbeat: new Date(),
      ...(body.agent_version ? { agentVersion: body.agent_version } : {}),
      metadata: sql`${cacheNodes.metadata} || ${JSON.stringify(metadata)}::jsonb`,
      updatedAt: new Date(),
    }).where(eq(cacheNodes.id, id)).returning();
    if (!row) return c.json({ error: 'cache node is not registered' }, 404);
    return c.json({
      ok: true,
      node: nodeView(row),
      serve_data: cacheNodeShouldServeData(row.state),
      grant_keyring: {
        purpose: grantIdentity.data_plane_grant_purpose,
        active_kid: grantIdentity.data_plane_grant_active_kid,
        keys: grantIdentity.data_plane_grant_public_keys,
      },
    });
  });
