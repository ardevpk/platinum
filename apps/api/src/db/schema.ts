// AegentCloud — control plane Postgres schema (Drizzle).
// Reference: BUILD.md §7.3.

import { pgTable, text, integer, bigint, jsonb, timestamp, primaryKey, index, boolean } from 'drizzle-orm/pg-core';

export const orgs = pgTable('orgs', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // null for legacy orgs; otherwise the user who created it (org_owner row also marks them owner)
  ownerUserId: text('owner_user_id'),
  // Personal orgs are auto-created on signup and can't be left or renamed via the UI.
  personal: integer('personal').notNull().default(0),
  // GPU-passthrough feature flag. 0 = sandbox POST refuses gpus>0 (403). 1 =
  // org may request up to the schema cap (max=8 per sandbox); the scheduler
  // still gates on cluster-wide gpu_total - gpu_allocated. Toggle via
  // POST /internal/admin/orgs/:id/gpu-enabled {enabled:true}. Single int
  // instead of a jsonb features blob to keep the index + check trivial —
  // promote to jsonb when a second flag lands.
  gpuEnabled: integer('gpu_enabled').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),                          // user_<ulid>
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),        // PHC-string from Bun.password.hash (argon2id)
  name: text('name'),
  defaultOrgId: text('default_org_id').references(() => orgs.id, { onDelete: 'set null' }),
  // Super-admin flag — same authority as the env ADMIN_TOKEN. Lets a human
  // log into the dashboard with email + password and reach /internal/* +
  // every org's data. Default 0 so signups never auto-promote.
  isSuperAdmin: integer('is_super_admin').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// Pending org invitations. Single-use opaque token (sha256-hashed at rest);
// inviter sees the plaintext once and shares it out-of-band (email/Slack).
// Unaccepted invites expire after 7 days; accepted ones stay as audit history.
export const orgInvites = pgTable('org_invites', {
  id:         text('id').primaryKey(),
  orgId:      text('org_id').notNull().references(() => orgs.id),
  email:      text('email').notNull(),
  role:       text('role').notNull(),  // admin | member  (not 'owner' — only ownership transfer can mint owner)
  codeHash:   text('code_hash').notNull().unique(),
  invitedBy:  text('invited_by').notNull().references(() => users.id),
  expiresAt:  timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  acceptedBy: text('accepted_by').references(() => users.id),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgIdx:   index('org_invites_org_idx').on(t.orgId),
  emailIdx: index('org_invites_email_idx').on(t.email),
}));

// Many-to-many: a user belongs to one or more orgs with a role.
export const orgMembers = pgTable('org_members', {
  orgId:  text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role:   text('role').notNull(),  // owner | admin | member
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.userId] }),
  userIdx: index('org_members_user_idx').on(t.userId),
}));

// One-shot password reset codes. The plaintext is shown ONCE (in dev: in
// the response body; in prod: would be emailed). Hashed at rest. 30-min
// TTL by default. Consuming is atomic — set consumed_at + delete other
// open codes for the user in the same tx so a leaked code can't be reused.
export const passwordResets = pgTable('password_resets', {
  id:         text('id').primaryKey(),
  userId:     text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeHash:   text('code_hash').notNull().unique(),
  expiresAt:  timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  ip:         text('ip'),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ userIdx: index('password_resets_user_idx').on(t.userId) }));

// Browser-session table — opaque random tokens. Hashed at rest.
// Not to be confused with `sessions` (in-VM shell sessions, see below).
export const userSessions = pgTable('user_sessions', {
  id:        text('id').primaryKey(),                                  // sess_<ulid>
  tokenHash: text('token_hash').notNull().unique(),                    // sha256(token)
  userId:    text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  // The org this session is currently scoped to. Switching orgs updates this row.
  activeOrgId: text('active_org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  userAgent: text('user_agent'),
  ip:        text('ip'),
}, (t) => ({ userIdx: index('user_sessions_user_idx').on(t.userId) }));

export const apiKeys = pgTable('api_keys', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  // Attribution: which user minted this key. Null = legacy / system-issued.
  userId: text('user_id').references(() => users.id),
  prefix: text('prefix').notNull().unique(),
  hash: text('hash').notNull(),
  scopes: jsonb('scopes').notNull().$type<string[]>(),
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

// One-time bootstrap tokens minted by a super-admin to authorise a new
// host's first `POST /internal/hosts/register` call. Without this, every
// new host had to be hand-configured with ADMIN_TOKEN in its systemd unit
// — so adding capacity meant SSHing the box and editing a service file.
// Tokens are single-use, short-lived (1h default), sha256-hashed at rest.
// Plaintext is returned exactly once at mint time.
export const hostBootstrapTokens = pgTable('host_bootstrap_tokens', {
  id:            text('id').primaryKey(),
  tokenHash:     text('token_hash').notNull().unique(),
  label:         text('label'),           // operator-supplied name e.g. "us-east-1 expansion"
  region:        text('region'),          // hint baked into the install command
  createdBy:     text('created_by').notNull(),  // user_id or 'admin-token'
  expiresAt:     timestamp('expires_at',  { withTimezone: true }).notNull(),
  usedAt:        timestamp('used_at',     { withTimezone: true }),
  usedByHostId:  text('used_by_host_id'),
  createdAt:     timestamp('created_at',  { withTimezone: true }).defaultNow().notNull(),
});

export const hosts = pgTable('hosts', {
  id: text('id').primaryKey(),
  region: text('region').notNull(),
  zone: text('zone').notNull(),
  publicIp: text('public_ip').notNull(),
  internalIp: text('internal_ip'),
  state: text('state').notNull(), // registering | ready | draining | quarantined | gone
  cpuTotal: integer('cpu_total').notNull(),
  ramTotalMb: integer('ram_total_mb').notNull(),
  diskTotalGb: integer('disk_total_gb').notNull(),
  cpuAllocated: integer('cpu_allocated').notNull().default(0),
  ramAllocatedMb: integer('ram_allocated_mb').notNull().default(0),
  diskAllocatedGb: integer('disk_allocated_gb').notNull().default(0),
  lastHeartbeat: timestamp('last_heartbeat', { withTimezone: true }).notNull(),
  agentVersion: text('agent_version'),
  metadata: jsonb('metadata').$type<{ dataRoot?: string; gpuTotal?: number }>().default({}),
  gpuTotal: integer('gpu_total').notNull().default(0),
  gpuAllocated: integer('gpu_allocated').notNull().default(0),
  // Provider provenance — populated by host-agent at /register time from its
  // PROVIDER, PROVIDER_INSTANCE_ID, PROVIDER_REGION env vars (set by the
  // unified host-install.sh). Empty for legacy hosts registered before the
  // provider abstraction landed. cloud_providers.id links back to the row
  // that holds the encrypted creds we'd use to terminate / reboot the box.
  provider:           text('provider').notNull().default(''),
  providerInstanceId: text('provider_instance_id').notNull().default(''),
  providerRegion:     text('provider_region').notNull().default(''),
  providerId:         text('provider_id').references(() => cloudProviders.id, { onDelete: 'set null' }),
  // Cost tracking. Per-hour list price in USD cents (1¢ resolution is fine
  // for hosts costing $0.10–$50/h). Recorded at provision time from the
  // provider's pricing table (see infra/scripts/providers/*.sh `--print-price`)
  // so the billing sampler can attribute spend to a real source of truth
  // without scraping the cloud API every minute. 0 = unknown / on-prem.
  pricePerHourCents:  integer('price_per_hour_cents').notNull().default(0),
  // Lifetime cumulative cost (USD cents) — updated each minute by the
  // billing sampler: cents += (uptime_seconds / 3600) * pricePerHourCents.
  // Lets `/v1/admin/spend` answer "what did this fleet cost since
  // first registration?" without joining heartbeats.
  lifetimeCostCents:  integer('lifetime_cost_cents').notNull().default(0),
  // SKU label as the provider returned it ("g4dn.metal", "L4-1-24G", "GEX44").
  // Pure metadata; the price column is the source of truth for billing.
  providerSku:        text('provider_sku').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  stateIdx: index('hosts_state_idx').on(t.state, t.region),
  providerIdx: index('hosts_provider_idx').on(t.provider, t.providerInstanceId),
}));

// Provider credentials, stored encrypted at rest (AES-256-GCM via apps/api/src/secrets.ts).
// One row per (provider, account/label) pair. We do NOT keep plaintext anywhere
// — the secrets_enc field is decrypted only inside CP and only at provision time,
// then passed to the provider script via env vars within a single process scope.
//
// `kind` is the discriminator the provision dispatcher uses to pick which script:
//   aws       → infra/scripts/providers/aws.sh
//   scaleway  → infra/scripts/providers/scaleway.sh
//   hetzner   → infra/scripts/providers/hetzner.sh
//
// Plaintext shape per kind (encrypted into secrets_enc):
//   aws      → {accessKeyId, secretAccessKey, region}
//   scaleway → {accessKey, secretKey, projectId, orgId}
//   hetzner  → {apiToken}            -- robot API uses Basic Auth: stored as token
export const cloudProviders = pgTable('cloud_providers', {
  id:          text('id').primaryKey(),
  kind:        text('kind').notNull(),
  name:        text('name').notNull(),
  defaultRegion: text('default_region'),
  // {nonce, ciphertext} base64-encoded; decrypted via secrets.ts decrypt()
  secretsEnc:  jsonb('secrets_enc').$type<{ n: string; c: string }>().notNull(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy:   text('created_by'),
}, (t) => ({
  kindNameIdx: index('cloud_providers_kind_name_idx').on(t.kind, t.name),
}));

export const templates = pgTable('templates', {
  id: text('id').primaryKey(),
  orgId: text('org_id').references(() => orgs.id), // null = global
  name: text('name').notNull(),
  version: text('version').notNull(),
  // Region pin: null = anywhere; otherwise templates can only be built / used
  // from sandboxes scheduled to a host in that region. The on-disk rootfs
  // lives only on hosts in the home region; cross-region use would need
  // S3-backed image distribution (not v1).
  region: text('region'),
  kernelPath: text('kernel_path').notNull(),    // path on host filesystem (v1)
  rootfsPath: text('rootfs_path').notNull(),
  defaultCpu: integer('default_cpu').notNull(),
  defaultRamMb: integer('default_ram_mb').notNull(),
  defaultDiskGb: integer('default_disk_gb').notNull(),
  state: text('state').notNull(), // building | ready | failed | deprecated
  // Content hash of rootfsPath (sha256). Auto-computed on register if absent.
  // Lets callers verify a template is byte-identical to what they expect — and
  // gives us a stable "image identity" that survives renames or `version` bumps.
  contentHash: text('content_hash'),
  image: text('image'),
  entrypoint: text('entrypoint'),
  // Optional readiness probe baked into the template — e.g. "curl -fsS localhost:8000/health".
  // /sbin/dnah-app waits for this command to exit 0 before invm-agent reports the sandbox
  // ready. Lets users skip wait-for-app-startup in their client code (E2B's setStartCmd
  // + readyCmd parity).
  readyCmd: text('ready_cmd'),
  buildLogs: text('build_logs'),
  // Declarative build spec (steps[]) if this template was produced via /from-spec.
  // Stored so we can rebuild deterministically + show the recipe in the panel.
  buildSpec: jsonb('build_spec').$type<unknown>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// (Removed: `sessions` + `session_commands` tables. Used by the unused
// /v1/sandboxes/:id/sessions endpoint set; no consumer in dashboard, SDK,
// or CLI. See research/decomposition/02-essential-vs-accidental.md.)

// Outbound webhooks per org — same shape Daytona / E2B publish. Events fire on
// every sandbox state transition + template/volume lifecycle. HMAC-SHA256 over
// the JSON body with `secret`, header `x-dnah-signature: sha256=<hex>`.
export const webhooks = pgTable('webhooks', {
  id:        text('id').primaryKey(),
  orgId:     text('org_id').notNull().references(() => orgs.id),
  url:       text('url').notNull(),
  secret:    text('secret').notNull(),
  events:    jsonb('events').$type<string[]>().notNull().default([]),
  enabled:   boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// One row per delivery attempt cycle. The emitter writes a 'pending' row
// up front, posts to the URL, then updates with success/failed. A background
// loop picks failed-but-eligible rows (attempt < max, next_retry_at <= now)
// and retries with exponential backoff: 30s, 2m, 10m, 1h, 6h, then dead_letter.
// Lets users see WHY their webhook isn't firing (4xx, timeout, DNS) instead
// of "I never got it".
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id:                 text('id').primaryKey(),
  webhookId:          text('webhook_id').notNull().references(() => webhooks.id, { onDelete: 'cascade' }),
  orgId:              text('org_id').notNull(),
  event:              text('event').notNull(),
  payload:            jsonb('payload').$type<Record<string, unknown>>().notNull(),
  // pending | success | failed | dead_letter
  status:             text('status').notNull().default('pending'),
  attempt:            integer('attempt').notNull().default(0),  // 0=initial, 1..N=retries
  responseCode:       integer('response_code'),
  responseBodySample: text('response_body_sample'),
  errorMessage:       text('error_message'),
  // null when not eligible to retry (success or dead_letter); populated when
  // status='failed' and attempt < max so the retry loop's WHERE next_retry_at
  // <= now() is the single source of truth.
  nextRetryAt:        timestamp('next_retry_at', { withTimezone: true }),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  finishedAt:         timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  // Picker query: WHERE status='failed' AND next_retry_at <= now()
  retryIdx: index('webhook_deliveries_retry_idx').on(t.status, t.nextRetryAt),
  hookIdx:  index('webhook_deliveries_hook_idx').on(t.webhookId, t.createdAt),
}));

// Revoked HMAC port-exposure tokens. The edge proxy checks here before letting a
// signed URL through; tokens with future-expiry are kept until their natural ttl.
export const tokenRevocations = pgTable('token_revocations', {
  token:     text('token').primaryKey(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }).defaultNow().notNull(),
  reason:    text('reason'),
});

export const sandboxes = pgTable('sandboxes', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  templateId: text('template_id').notNull().references(() => templates.id),
  // ON DELETE SET NULL: soft-deleted sandbox rows live on for audit/billing
  // trail; the FK shouldn't pin the hosts row when an operator removes the
  // host. Active sandboxes are blocked separately by the API handler.
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  // Region pin: denormalized from the chosen host on placement so cross-region
  // moves require an explicit /restore-from-backup (which re-schedules).
  // Lets the dashboard + scheduler reason about region without joining hosts.
  region: text('region'),
  // Lifecycle type — Daytona-style shorthand.
  //   'persistent' (default): user explicitly wants this kept around,
  //                            all auto* = 0 unless they override.
  //   'ephemeral': Daytona Cloud defaults — autoStopMinutes=15,
  //                autoArchiveDays=7, autoDeleteDays=30, unless overridden.
  // The actual lifecycle is enforced by the auto* columns + the reconciler;
  // this column is the semantic intent so the dashboard can render a clear
  // badge + the spawn form can pick the right defaults.
  type: text('type').notNull().default('persistent'),
  state: text('state').notNull(),
  cpu: integer('cpu').notNull(),
  ramMb: integer('ram_mb').notNull(),
  diskGb: integer('disk_gb').notNull(),
  gpus: integer('gpus').notNull().default(0),
  vsockCid: integer('vsock_cid'),
  internalIp: text('internal_ip'),
  exposedPorts: jsonb('exposed_ports').$type<number[]>().default([]),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}),
  errorMessage: text('error_message'),
  // Auto-lifecycle (Daytona-style cost model). 0 = disabled, -1 = "never".
  autoStopMinutes:   integer('auto_stop_minutes').default(0),   // idle → stopped
  autoArchiveDays:   integer('auto_archive_days').default(0),   // stopped → archived
  autoDeleteDays:    integer('auto_delete_days').default(0),    // archived → deleted
  lastActivityAt:    timestamp('last_activity_at', { withTimezone: true }),
  // Default language for /run-code (python | bash | node). Falls back to "python".
  language:          text('language'),
  // Per-sandbox env vars exported to /etc/environment in the guest at boot.
  envVars:           jsonb('env_vars').$type<Record<string, string>>().default({}),
  // Lineage. Set at fork/clone time so the panel can render a tree and we can
  // refuse to delete a parent while live forks reference it.
  forkedFromId:      text('forked_from_id'),
  // Cross-host archive offload. Set when sandbox.archive uploads to S3-
  // compatible object storage; an unarchive on any host can re-fetch from
  // here. If null, archive is local-only and unarchive must run on the host
  // that holds the .tar.zst file. See docs/LIMITATIONS.md.
  archiveS3Bucket:   text('archive_s3_bucket'),
  archiveS3Key:      text('archive_s3_key'),
  archiveS3Etag:     text('archive_s3_etag'),
  archivedSizeBytes: bigint('archived_size_bytes', { mode: 'number' }),
  // Continuous backup of *running* sandboxes (Daytona-equivalent). The cron
  // every 60s queues sandbox.backup for STARTED rows whose lastBackupAt is
  // older than the configured interval. backupState is orthogonal to the
  // lifecycle state so we can show "running, backup in progress" without
  // muddling the start/stop machine. backup* columns track the latest
  // successful upload — if the host dies, /restore-from-backup pulls these
  // bytes onto a freshly-scheduled host.
  backupState:        text('backup_state').default('none'), // none|pending|in_progress|completed|error
  lastBackupAt:       timestamp('last_backup_at', { withTimezone: true }),
  backupS3Bucket:     text('backup_s3_bucket'),
  backupS3Key:        text('backup_s3_key'),
  backupS3Etag:       text('backup_s3_etag'),
  backupSizeBytes:    bigint('backup_size_bytes', { mode: 'number' }),
  // Per-sandbox backup interval. 0 disables continuous backup; the column
  // exists so org admins can override globally for compliance / cost reasons.
  backupIntervalMin:  integer('backup_interval_min').default(60),
  // Set on /restore-from-backup so we can show lineage in the panel and
  // unwind a bad migration ("which host was this on before?").
  prevHostId:         text('prev_host_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgStateIdx:    index('sbx_org_state_idx').on(t.orgId, t.state),
  hostStateIdx:   index('sbx_host_state_idx').on(t.hostId, t.state),
  forkedFromIdx:  index('sbx_forked_from_idx').on(t.forkedFromId),
  // The backup-cron's hot path: "running sandboxes whose last backup is old".
  // Without this index it'd full-scan sandboxes every minute.
  backupDueIdx:   index('sbx_backup_due_idx').on(t.backupState, t.lastBackupAt),
}));

// Pending commands the host agent should execute. Host agent polls for new rows.
// Simple queue: one row per command, status transitions: pending → in_progress → done|failed
export const hostCommands = pgTable('host_commands', {
  id: text('id').primaryKey(),
  // ON DELETE CASCADE: host_commands is a queue, not an audit log
  // (audit_events covers that). When an operator removes a host, the
  // queue's purpose is over — cascade the rows.
  hostId: text('host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  sandboxId: text('sandbox_id'),
  op: text('op').notNull(), // 'sandbox.create' | 'sandbox.exec' | 'sandbox.stop' | 'sandbox.delete'
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('pending'),
  result: jsonb('result'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  pickedAt: timestamp('picked_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  // Per-op visibility timeout: seconds since picked_at after which the
  // reconciler marks an in_progress command as failed (assumes the
  // host-agent crashed). User-facing ops (exec, files, run-code) set
  // 60s; background ops (archive, backup) set 1800s. Default protects
  // legacy enqueuers that haven't been updated.
  visibilityTimeoutS: integer('visibility_timeout_s').notNull().default(1800),
  // Retry counters. attempts is bumped each time a failed command is
  // re-enqueued (status flipped back to 'pending' + picked_at cleared).
  // When attempts >= max_attempts the command stays failed and the
  // sandbox/volume row gets its failed-state propagation. Default
  // max_attempts=1 means "no retry" — opt-in per op.
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(1),
}, (t) => ({
  hostStatusIdx: index('cmd_host_status_idx').on(t.hostId, t.status, t.createdAt),
}));

export const volumes = pgTable('volumes', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  // ON DELETE SET NULL: a soft-deleted volume still references its host
  // via FK; SET NULL keeps the audit row intact when the host is removed.
  // Live volumes block the host delete via the API handler's volume_count check.
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),  // null until first attach
  sizeGb: integer('size_gb').notNull(),
  backingType: text('backing_type').notNull().default('local_nvme'), // 'local_nvme' | 'scaleway_sbs'
  backingPath: text('backing_path'),                                   // /var/dnah/data/volumes/<id>.ext4 once allocated
  state: text('state').notNull(),                                      // 'pending' | 'available' | 'attached' | 'deleted'
  attachedTo: text('attached_to').references(() => sandboxes.id),
  // Guest-side device path the host-agent picked when hot-attaching (e.g.
  // /dev/vdb). Stored so /detach knows what to umount + which CH disk id
  // to remove.
  attachedDevicePath: text('attached_device_path'),
  attachedAt: timestamp('attached_at', { withTimezone: true }),
  mountPath: text('mount_path').default('/mnt/data'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const snapshots = pgTable('snapshots', {
  id: text('id').primaryKey(),
  sandboxId: text('sandbox_id').notNull().references(() => sandboxes.id),
  manifestKey: text('manifest_key').notNull(),
  manifestSignature: text('manifest_signature').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  uniqueBytes: bigint('unique_bytes', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  sbxIdx: index('snapshots_sandbox_idx').on(t.sandboxId, t.createdAt),
}));

export const auditEvents = pgTable('audit_events', {
  id: text('id').primaryKey(),
  orgId: text('org_id').references(() => orgs.id),
  apiKeyId: text('api_key_id'),
  action: text('action').notNull(),
  resourceType: text('resource_type'),
  resourceId: text('resource_id'),
  metadata: jsonb('metadata').default({}),
  ip: text('ip'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('audit_org_time_idx').on(t.orgId, t.createdAt),
}));

export const billingEvents = pgTable('billing_events', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  sandboxId: text('sandbox_id'),
  eventType: text('event_type').notNull(),
  sizeClass: text('size_class'),
  storageTier: text('storage_tier'),
  quantity: bigint('quantity', { mode: 'number' }).notNull(),
  unitPriceMicros: bigint('unit_price_micros', { mode: 'number' }).notNull(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
}, (t) => ({
  orgTsIdx: index('bill_org_ts_idx').on(t.orgId, t.ts),
}));
