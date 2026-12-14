// Synthetic data only. Shared by the browser smoke test and local demo server.
export function adminFixture(path) {
  const now = new Date().toISOString();
  const hosts = [0, 1].map(i => ({
    id: `demo-host-0${i + 1}`, region: 'eu-west', zone: 'eu-demo-1', family: 'standard',
    state: 'ready', lastHeartbeat: now, ramTotalMb: 51200, ramAllocatedMb: 12288,
    cpuTotal: 32, cpuAllocated: 10, cpuUsedPct: 18 + i * 9, memUsedPct: 22 + i * 7, load1: 2.4,
  }));
  if (path.endsWith('regions.json')) return { regions: [] };
  if (path.endsWith('get-session')) return { user: { name: 'Demo operator', email: 'operator@example.com' } };
  if (path.endsWith('capacity.json')) return {
    cluster: { ram_pct: 24, ram_allocated_mb: 24576, ram_total_mb: 102400, cpu_pct: 31,
      cpu_allocated: 20, cpu_total: 64, cpu_used_pct_avg: 18, cpu_used_pct_max: 27,
      mem_used_pct_avg: 22, mem_used_pct_max: 29, mem_refuse_pct: 90, hosts_total: 2,
      hosts_ready: 2, running_sbx: 12, headroom_std: 35, std_ram_mb: 2048, std_cpu: 2 },
    hosts, recent_no_capacity: [], stats: {},
    hourly_created: Array.from({ length: 24 }, (_, i) => ({
      hour: new Date(Date.now() - (23 - i) * 3600000).toISOString(), n: 4 + (i * 7) % 19,
    })),
    rejection_summary: { last_5_min: 0, last_hour: 0, last_hour_exact: true },
  };
  if (path.endsWith('capacity-plan.json')) return { plans: [], orgs: [], findings: [] };
  if (path.endsWith('overview.json')) return { hosts: [], sandboxes: [], templates: [], stats: {}, now };
  if (path.endsWith('stuck.json')) return { stuck: [], count: 0 };
  if (path.endsWith('config.json')) return { config: [] };
  if (path.endsWith('orgs.json') || path.endsWith('top-orgs.json')) return { orgs: [], rows: [], total: 0 };
  return { rows: [], total: 0, has_more: false };
}
