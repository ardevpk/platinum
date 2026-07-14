'use client';

// Interactive economics — Platinum vs the field, plus Platinum's own rate card.
// Two sliders (concurrent sandboxes × hours/month) drive a live monthly-cost
// comparison. All $/hr are for a 2 vCPU · 4 GB unit, on-demand, published list
// pricing (Jul 2026), normalized to a running hour.
//
//   Platinum   $0.0168/vCPU·hr + $0.0054/GiB·hr          → 0.0552  (⅓ of Daytona — live billed rate)
//   Fly.io     performance-2x preset · 4 GB              → 0.0894  (raw microVM)
//   AWS Fargate$0.04048/vCPU·hr + $0.004445/GB·hr        → 0.0987  (raw)
//   E2B        $0.000028/s (2 vCPU) + $0.0000045/GiB·s   → 0.1656  (managed sandbox)
//   Daytona    $0.0504/vCPU·hr + $0.0162/GiB·hr          → 0.1656  (managed sandbox)

import { useState } from 'react';

const PROVIDERS: { name: string; rate: number; hero?: boolean; raw?: boolean }[] = [
  { name: 'Platinum', rate: 0.0552, hero: true },
  { name: 'Fly.io', rate: 0.0894, raw: true },
  { name: 'AWS Fargate', rate: 0.0987, raw: true },
  { name: 'E2B', rate: 0.1656 },
  { name: 'Daytona', rate: 0.1656 },
];

// Platinum's own rates — billed per second, shown per hour (disk per month).
const RATE_CARD = [
  { v: '$0.0168', u: 'vCPU · hr' },
  { v: '$0.0054', u: 'GB RAM · hr' },
  { v: '$0.026', u: 'GB disk · mo' },
];

const money = (n: number): string =>
  n >= 1000
    ? '$' + (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k'
    : '$' + n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 2 : 0 });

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
        <span className="text-[10.5px] uppercase tracking-[0.18em]" style={{ color: 'var(--pt-500)' }}>{label}</span>
        <span className="pt-metal text-[16px] tabular-nums" style={{ fontWeight: 600 }}>{fmt(value)}</span>
      </div>
      <input
        type="range" min={min} max={max} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="pt-range"
        style={{ background: `linear-gradient(90deg, var(--pt-400) ${pct}%, var(--pt-800) ${pct}%)` }}
        aria-label={label}
      />
    </div>
  );
}

export default function Economics() {
  const [count, setCount] = useState(50);
  const [hours, setHours] = useState(200);

  const rows = PROVIDERS.map((p) => ({ ...p, cost: count * hours * p.rate }));
  const max = Math.max(...rows.map((r) => r.cost)) || 1;
  const platinum = rows.find((r) => r.hero)!;
  const daytona = rows.find((r) => r.name === 'Daytona')!;
  const saveAbs = daytona.cost - platinum.cost;
  const savePct = daytona.cost ? Math.round((1 - platinum.cost / daytona.cost) * 100) : 0;

  return (
    <div style={{ maxWidth: 880 }}>
      <div className="pt-frame">
        {/* controls */}
        <div className="grid sm:grid-cols-2 gap-x-12 gap-y-7 px-6 py-7 pt-frame-b">
          <Slider label="Concurrent sandboxes" value={count} min={1} max={500} onChange={setCount} fmt={(v) => v.toLocaleString()} />
          <Slider label="Hours / month · each" value={hours} min={1} max={730} onChange={setHours} fmt={(v) => (v >= 730 ? 'always-on' : v + ' h')} />
        </div>

        {/* live comparison */}
        <div className="px-6 py-7 space-y-3.5">
          {rows.map((r) => (
            <div key={r.name} className="flex items-center gap-4">
              <div className="w-[104px] shrink-0 text-[12.5px] flex items-baseline gap-1.5" style={{ color: r.hero ? 'var(--pt-100)' : 'var(--pt-400)' }}>
                {r.name}{r.raw && <span className="text-[9px] uppercase tracking-wider" style={{ color: 'var(--pt-600)' }}>raw</span>}
              </div>
              <div className="flex-1 h-6" style={{ background: 'var(--pt-900)' }}>
                <div className="h-full" style={{ width: (r.cost / max) * 100 + '%', minWidth: 2, background: r.hero ? 'linear-gradient(90deg, var(--pt-200), var(--pt-500))' : 'var(--pt-800)', transition: 'width .12s ease-out' }} />
              </div>
              <div className="w-[92px] shrink-0 text-right text-[13px] tabular-nums" style={{ color: r.hero ? 'var(--pt-100)' : 'var(--pt-400)', fontWeight: r.hero ? 600 : 400 }}>
                {money(r.cost)}<span style={{ color: 'var(--pt-600)', fontSize: 10 }}>/mo</span>
              </div>
            </div>
          ))}
        </div>

        {/* savings vs the managed sandboxes */}
        <div className="px-6 py-5 pt-frame-t flex items-baseline justify-between flex-wrap gap-x-4 gap-y-1" style={{ background: 'var(--pt-900)' }}>
          <div className="text-[11px]" style={{ color: 'var(--pt-500)' }}>vs Daytona · 2 vCPU · 4 GB · on-demand</div>
          <div className="text-[13px]" style={{ color: 'var(--pt-300)' }}>
            save <span className="pt-metal" style={{ fontWeight: 600 }}>{money(saveAbs)}/mo</span>
            <span style={{ color: 'var(--pt-600)' }}> · </span>
            <span style={{ color: 'var(--pt-100)' }}>{savePct}%</span> less
          </div>
        </div>
      </div>

      {/* Platinum's own rate card */}
      <div className="pt-frame pt-frame-t" style={{ marginTop: -1 }}>
        <div className="px-6 py-3.5 pt-frame-b flex items-baseline justify-between">
          <span className="pt-label" style={{ fontSize: 10 }}>Platinum rates</span>
          <span className="text-[10.5px]" style={{ color: 'var(--pt-600)' }}>billed by the second</span>
        </div>
        <div className="grid grid-cols-3">
          {RATE_CARD.map((r, i) => (
            <div key={r.u} className={'px-6 py-5 ' + (i > 0 ? 'pt-frame-l' : '')}>
              <div className="pt-metal text-[19px] tabular-nums" style={{ fontWeight: 600 }}>{r.v}</div>
              <div className="text-[10.5px] mt-1" style={{ color: 'var(--pt-500)' }}>{r.u}</div>
            </div>
          ))}
        </div>
      </div>

      <p className="mt-3 text-[10.5px] leading-relaxed" style={{ color: 'var(--pt-600)', maxWidth: 680 }}>
        Per 2 vCPU · 4 GB unit, on-demand — published list pricing, Jul 2026. Fly and AWS are raw microVMs; you build the sandbox layer.
      </p>
    </div>
  );
}
