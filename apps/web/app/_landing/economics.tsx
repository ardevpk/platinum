'use client';

// Interactive pricing — Platinum vs the sandbox clouds. Pick a box spec
// (vCPU / RAM / disk), fleet size, and hours; every provider's monthly cost is
// computed from its published per-unit list rates (Jul 2026), verified against
// each vendor's pricing page. Normalized to a running hour; disk persists the
// full month.
//
//   per vCPU·hr   per GiB RAM·hr   disk per GB·mo
//   Platinum      $0.0168      $0.0054          $0.026
//   E2B           $0.0504      $0.0162          included   ($0.000014/vCPU·s, $0.0000045/GiB·s)
//   Daytona       $0.0504      $0.0162          $0.079 after 5 GiB free  ($0.000108/GiB·hr)
//   Modal         $0.0710      $0.0242          included   ($0.00003942/core·s, 1 core = 2 vCPU; $0.00000672/GiB·s; excl. ≥1.25× region multiplier)
//   AWS MicroVMs  $0.0997      $0.0132          included ≤32 GB   (Lambda MicroVMs, GA Jun 2026: $0.0000276944/vCPU·s + $0.0000036667/GB·s, us-east-1 ARM;
//                                                snapshot storage $0.08/GB·mo + $0.02/GB read/write EXCLUDED — usage-dependent)
//   Vercel        $0.128 ACTIVE-CPU + $0.0212 GiB·hr provisioned — shown at 100% CPU (comparison-consistent: every row assumes a
//                 working box). Idle-floor is $0.0848/hr for 2v/4GB. 32 GB disk included. vercel.com/docs/sandbox/pricing
//   Fly Sprites   $0.07/CPU·hr + $0.04375/GB·hr (sprites.dev — Fly's agent-sandbox SKU; zero idle billing)
//
//   Researched but DELIBERATELY not shown (user call: keep the table to recognizable names; full research in the 2026-07-22
//   landscape report): Northflank $0.0667/hr, Novita $0.0936, Morph Cloud $0.10 (MCU bundles), Freestyle $0.132,
//   Together Code Sandbox $0.149, CreateOS/Blaxel/exe.dev ≈$0.166, Google Agent Engine ~$0.206 (preview), AgentCore $0.217,
//   Beam $0.227, Runloop $0.317, HopX $0.42/hr flat, Box/ascii.dev ($20/mo bundle, single 4v/8GB size @ ~$0.036/hr — the one
//   provider that undercuts Platinum, on a non-comparable model), Azure sessions + Together Code Interpreter ($0.03/session flat).
//
// Competitor names live ONLY in this comparison — nowhere else on the page
// (user's rule: compare here, don't name-drop in copy).

import { useState } from 'react';

type Rates = { cpu: number; ram: number; disk: number; diskFree?: number }; // $/vCPU·hr, $/GiB·hr, $/GB·mo, free GB
type Provider = { name: string; rates: Rates; hero?: boolean; url?: string };

const PROVIDERS: Provider[] = [
  { name: 'Platinum',     rates: { cpu: 0.0168, ram: 0.0054, disk: 0.026 }, hero: true },
  { name: 'E2B',          rates: { cpu: 0.0504, ram: 0.0162, disk: 0 }, url: 'https://e2b.dev/pricing' },
  { name: 'Daytona',      rates: { cpu: 0.0504, ram: 0.0162, disk: 0.079, diskFree: 5 }, url: 'https://www.daytona.io/pricing' },
  { name: 'Modal',        rates: { cpu: 0.0710, ram: 0.0242, disk: 0 }, url: 'https://modal.com/pricing' },
  { name: 'AWS MicroVMs', rates: { cpu: 0.0997, ram: 0.0132, disk: 0 }, url: 'https://aws.amazon.com/lambda/lambda-microvms/' },
  { name: 'Vercel Sandbox', rates: { cpu: 0.128, ram: 0.0212, disk: 0 }, url: 'https://vercel.com/docs/sandbox/pricing' },
  { name: 'Fly Sprites',  rates: { cpu: 0.07, ram: 0.04375, disk: 0 }, url: 'https://sprites.dev' },
];

const CPU_OPTS = [1, 2, 4, 8];
const RAM_OPTS = [1, 2, 4, 8, 16];
const DISK_OPTS = [5, 10, 20, 50];

const monthly = (r: Rates, cpu: number, ram: number, disk: number, count: number, hours: number): number =>
  count * (hours * (r.cpu * cpu + r.ram * ram) + r.disk * Math.max(0, disk - (r.diskFree ?? 0)));

const money = (n: number): string =>
  n >= 10000
    ? '$' + Math.round(n / 1000) + 'k'
    : '$' + n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 2 : 0 });

function Picker({
  label, unit, opts, value, onChange,
}: {
  label: string; unit: string; opts: number[]; value: number; onChange: (v: number) => void;
}) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-[0.18em] mb-2" style={{ color: 'var(--pt-400)' }}>{label}</div>
      <div className="flex">
        {opts.map((o, i) => {
          const on = o === value;
          return (
            <button
              key={o}
              type="button"
              onClick={() => onChange(o)}
              className="px-3 py-1.5 text-[12px] tabular-nums"
              style={{
                border: '1px solid var(--pt-800)',
                marginLeft: i > 0 ? -1 : 0,
                color: on ? 'var(--pt-100)' : 'var(--pt-500)',
                background: on ? 'var(--pt-900)' : 'transparent',
                borderBottomColor: on ? 'var(--pt-200)' : 'var(--pt-800)',
                cursor: 'pointer',
              }}
            >
              {o}<span style={{ fontSize: 9, color: on ? 'var(--pt-400)' : 'var(--pt-600)', marginLeft: 2 }}>{unit}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Slider({
  label, value, min, max, onChange, fmt,
}: {
  label: string; value: number; min: number; max: number;
  onChange: (v: number) => void; fmt: (v: number) => string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="flex items-baseline justify-between mb-3">
        <span className="text-[10px] uppercase tracking-[0.18em]" style={{ color: 'var(--pt-400)' }}>{label}</span>
        <span className="pt-metal text-[18px] tabular-nums" style={{ fontWeight: 600 }}>{fmt(value)}</span>
      </div>
      <input
        type="range" min={min} max={max} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="pt-range"
        style={{ background: `linear-gradient(90deg, var(--pt-300) ${pct}%, var(--pt-800) ${pct}%)` }}
        aria-label={label}
      />
    </div>
  );
}

export default function Economics() {
  const [cpu, setCpu] = useState(2);
  const [ram, setRam] = useState(4);
  const [disk, setDisk] = useState(10);
  const [count, setCount] = useState(10);
  const [hours, setHours] = useState(200);

  // hero first, competitors sorted cheapest → priciest (order shifts with the
  // spec — e.g. RAM-heavy boxes make AWS undercut Modal)
  const priced = PROVIDERS.map((p) => ({ ...p, cost: monthly(p.rates, cpu, ram, disk, count, hours) }));
  const rows = [priced[0], ...priced.slice(1).sort((a, b) => a.cost - b.cost)];
  const max = Math.max(...rows.map((r) => r.cost)) || 1;
  const pt = rows[0].cost;
  const cheapestAlt = Math.min(...rows.slice(1).map((r) => r.cost));
  const savePct = Math.round((1 - pt / cheapestAlt) * 100);

  return (
    <div style={{ maxWidth: 880 }}>
      <div className="pt-frame pt-corners">
        <span className="pt-tick-bl" aria-hidden />
        <span className="pt-tick-br" aria-hidden />

        {/* spec — one sandbox */}
        <div className="flex flex-wrap gap-x-10 gap-y-5 px-6 py-6 pt-frame-b">
          <Picker label="vCPU" unit="" opts={CPU_OPTS} value={cpu} onChange={setCpu} />
          <Picker label="RAM" unit="GB" opts={RAM_OPTS} value={ram} onChange={setRam} />
          <Picker label="Disk" unit="GB" opts={DISK_OPTS} value={disk} onChange={setDisk} />
        </div>

        {/* fleet */}
        <div className="grid sm:grid-cols-2 gap-x-12 gap-y-7 px-6 py-6 pt-frame-b">
          <Slider label="Concurrent sandboxes" value={count} min={1} max={500} onChange={setCount} fmt={(v) => (v >= 500 ? '500+' : v.toLocaleString())} />
          <Slider label="Hours / month · each" value={hours} min={1} max={730} onChange={setHours} fmt={(v) => (v >= 730 ? 'always-on' : v + ' h')} />
        </div>

        {/* live comparison — the only place competitor names appear */}
        <div className="px-6 py-7 space-y-3.5">
          {rows.map((r) => (
            <div key={r.name} className="pt-econ-row flex items-center gap-4">
              <div className="pt-econ-name w-[124px] shrink-0 text-[13px]" style={{ color: r.hero ? 'var(--pt-100)' : 'var(--pt-300)', fontWeight: r.hero ? 600 : 400, whiteSpace: 'nowrap' }}>
                {r.url ? (
                  <a href={r.url} target="_blank" rel="noopener noreferrer" className="pt-econ-link" title={`${r.name} pricing`}>
                    {r.name}<span className="pt-econ-ext" aria-hidden>↗</span>
                  </a>
                ) : (
                  r.name
                )}
              </div>
              <div className="pt-econ-bar flex-1 h-7 relative" style={{ background: 'var(--pt-900)', boxShadow: 'inset 0 0 0 1px var(--pt-800)' }}>
                <div className="h-full" style={{
                  width: Math.max((r.cost / max) * 100, 0.5) + '%',
                  background: r.hero ? 'linear-gradient(90deg, var(--pt-100), var(--pt-400))' : 'var(--pt-700)',
                  transition: 'width .12s ease-out',
                }} />
                <div className="absolute inset-y-0 right-2 flex items-center text-[10px] tabular-nums" style={{ color: r.hero ? 'var(--pt-300)' : 'var(--pt-500)' }}>
                  {r.hero ? `−${savePct}% vs the cheapest alternative` : `${(r.cost / pt).toFixed(1).replace(/\.0$/, '')}× Platinum`}
                </div>
              </div>
              <div className="pt-econ-cost shrink-0 text-right text-[14px] tabular-nums" style={{ minWidth: 96, color: r.hero ? 'var(--pt-100)' : 'var(--pt-200)', fontWeight: r.hero ? 600 : 400, whiteSpace: 'nowrap' }}>
                {r.hero && (
                  <span className="mr-2 text-[12px]" style={{ color: 'var(--pt-500)', fontWeight: 400, textDecoration: 'line-through', textDecorationColor: 'var(--pt-400)' }}>
                    {money(cheapestAlt)}
                  </span>
                )}
                {money(r.cost)}<span style={{ color: 'var(--pt-500)', fontSize: 10 }}>/mo</span>
              </div>
            </div>
          ))}
          <div className="pt-3 text-[11.5px]" style={{ color: 'var(--pt-400)' }}>
            Platinum rates: <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.0168</span> vCPU·hr
            · <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.0054</span> GB RAM·hr
            · <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.026</span> GB disk·mo
            — billed by the second, prepaid credits.
          </div>
          <div className="pt-2 text-[10.5px]" style={{ color: 'var(--pt-500)' }}>
            Published per-unit list rates · on-demand · Jul 2026 · disk persists the full month, included where a vendor doesn't meter it ·
            AWS = Lambda MicroVMs (us-east-1, ARM; snapshot fees excluded) · Vercel Sandbox = active-CPU billing shown at full utilization ·
            Fly = Sprites
          </div>
        </div>
      </div>
    </div>
  );
}
