// Custom domain alerts for Platinum — the checks no off-the-shelf tool can
// write, because they need to know what a "stuck sandbox" or a "silent host" is.
//
// Runs on the control-plane host on a systemd timer (see
// infra/systemd/platinum-alert-cron.*). Each run queries Postgres for a small
// set of high-signal anomalies and, if any threshold is breached, POSTs a
// summary to PT_ALERT_WEBHOOK_URL (a Better Stack incident webhook or a Slack
// webhook — the body carries both a `text` and a structured `alerts` array).
//
// Idempotent and cheap: indexed count queries, no writes. No webhook set → it
// prints the findings and exits 0, so an operator can dry-run it by hand.
//
// The checks are deliberately the ones backed by RELIABLE timestamps, so they
// don't cry wolf:
//   - stuck_provisioning : created_at is exactly the state-entry time here.
//   - host_silent        : last_heartbeat is authoritative.
//   - queue_backlog      : a pending command older than N min isn't being picked.
//   - failed_commands    : finished_at bounds a recent failure burst.
//   - host_disk          : allocation vs capacity, a capacity early-warning.

import postgres from 'postgres';

export type Severity = 'critical' | 'warning';

export interface Alert {
  key: string;
  severity: Severity;
  message: string;
  count: number;
}

export interface Config {
  stuckProvisioningMin: number;
  hostSilentMin: number;
  queueBacklogMin: number;
  failedWindowMin: number;
  failedCountThreshold: number;
  diskFullPct: number;
  webhookUrl: string;
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const num = (k: string, d: number) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    stuckProvisioningMin: num('PT_ALERT_STUCK_PROVISIONING_MIN', 3),
    hostSilentMin:        num('PT_ALERT_HOST_SILENT_MIN', 3),
    queueBacklogMin:      num('PT_ALERT_QUEUE_BACKLOG_MIN', 2),
    failedWindowMin:      num('PT_ALERT_FAILED_WINDOW_MIN', 5),
    failedCountThreshold: num('PT_ALERT_FAILED_COUNT', 5),
    diskFullPct:          num('PT_ALERT_DISK_FULL_PCT', 90),
    webhookUrl:           env.PT_ALERT_WEBHOOK_URL ?? '',
  };
}

// Raw metrics gathered from the DB — separated from evaluation so evaluate() is
// pure and unit-testable without a database.
export interface Metrics {
  stuckProvisioning: number;
  silentHosts: number;
  queueBacklog: number;
  failedCommands: number;
  fullHosts: number;
}

export async function gather(sql: postgres.Sql, cfg: Config): Promise<Metrics> {
  const [stuck, silent, backlog, failed, full] = await Promise.all([
    sql`SELECT count(*)::int AS n FROM sandboxes
        WHERE deleted_at IS NULL AND state IN ('provisioning','starting')
          AND created_at < now() - make_interval(mins => ${cfg.stuckProvisioningMin})`,
    sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready'
          AND last_heartbeat < now() - make_interval(mins => ${cfg.hostSilentMin})`,
    sql`SELECT count(*)::int AS n FROM host_commands
        WHERE status = 'pending'
          AND created_at < now() - make_interval(mins => ${cfg.queueBacklogMin})`,
    sql`SELECT count(*)::int AS n FROM host_commands
        WHERE status = 'failed'
          AND finished_at > now() - make_interval(mins => ${cfg.failedWindowMin})`,
    sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND disk_total_gb > 0
          AND disk_allocated_gb::float / disk_total_gb >= ${cfg.diskFullPct} / 100.0`,
  ]);
  return {
    stuckProvisioning: stuck[0].n,
    silentHosts:       silent[0].n,
    queueBacklog:      backlog[0].n,
    failedCommands:    failed[0].n,
    fullHosts:         full[0].n,
  };
}

// Pure: metrics + config → the alerts that should fire.
export function evaluate(m: Metrics, cfg: Config): Alert[] {
  const alerts: Alert[] = [];
  if (m.stuckProvisioning > 0)
    alerts.push({ key: 'stuck_provisioning', severity: 'critical', count: m.stuckProvisioning,
      message: `${m.stuckProvisioning} sandbox(es) stuck in provisioning/starting >${cfg.stuckProvisioningMin}m (host-agent not completing spawns?)` });
  if (m.silentHosts > 0)
    alerts.push({ key: 'host_silent', severity: 'critical', count: m.silentHosts,
      message: `${m.silentHosts} ready host(s) silent >${cfg.hostSilentMin}m (no heartbeat — host down or not polling)` });
  if (m.queueBacklog > 0)
    alerts.push({ key: 'queue_backlog', severity: 'warning', count: m.queueBacklog,
      message: `${m.queueBacklog} command(s) pending >${cfg.queueBacklogMin}m unpicked (queue backing up)` });
  if (m.failedCommands >= cfg.failedCountThreshold)
    alerts.push({ key: 'failed_commands', severity: 'warning', count: m.failedCommands,
      message: `${m.failedCommands} host command(s) failed in the last ${cfg.failedWindowMin}m` });
  if (m.fullHosts > 0)
    alerts.push({ key: 'host_disk', severity: 'warning', count: m.fullHosts,
      message: `${m.fullHosts} ready host(s) at >=${cfg.diskFullPct}% disk allocation` });
  return alerts;
}

export function formatPayload(alerts: Alert[], hostname: string, iso: string) {
  const worst: Severity = alerts.some(a => a.severity === 'critical') ? 'critical' : 'warning';
  return {
    text: `🚨 Platinum ${worst} alert (${alerts.length}): ` + alerts.map(a => a.message).join(' | '),
    severity: worst,
    host: hostname,
    at: iso,
    alerts,
  };
}

async function postAlerts(url: string, payload: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`webhook POST ${res.status}`);
}

async function main() {
  const cfg = readConfig();
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) { console.error('[alert-cron] DATABASE_URL not set'); process.exit(2); }

  const sql = postgres(dbUrl, { max: 1, prepare: false, connect_timeout: 5, idle_timeout: 5 });
  try {
    const metrics = await gather(sql, cfg);
    const alerts = evaluate(metrics, cfg);
    console.log(`[alert-cron] metrics=${JSON.stringify(metrics)} alerts=${alerts.length}`);
    if (alerts.length === 0) return;

    const payload = formatPayload(alerts, process.env.HOSTNAME || 'cp', new Date().toISOString());
    if (!cfg.webhookUrl) {
      console.log('[alert-cron] PT_ALERT_WEBHOOK_URL unset — findings (dry-run):');
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    await postAlerts(cfg.webhookUrl, payload);
    console.log(`[alert-cron] posted ${alerts.length} alert(s) (${payload.severity})`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// Only run when executed directly (not when imported by the test).
if (import.meta.main) {
  main().catch((e) => { console.error('[alert-cron] fatal:', e); process.exit(1); });
}
