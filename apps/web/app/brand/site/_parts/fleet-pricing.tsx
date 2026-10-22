'use client';

// Competitive pricing for a fleet. Pick a preset (or a size and a disk), how
// many sandboxes run at once and how long each runs a month; every provider's
// monthly bill is computed from its own published per-unit list rates.
//
// BASIS (identical for everyone, as on the live page): vCPU, RAM and disk all
// billed per running hour; CPU at 100% utilisation (so active-CPU billers are
// not flattered); disk $/GB·month prorated ÷ 730; base-plan fees, egress,
// per-request charges, included allowances and free credits excluded.
//
// The first eight rows are copied from app/_landing/economics.tsx (researched
// 2026-07-23) and must stay in sync with it. The other six were read off each
// provider's own pricing page on 2026-10-22 (sources in NOTES below).
//
// CLAIM CHECK: the sizes offered here are the ones where Platinum is cheaper
// than every provider listed, in every combination with every disk option
// (2026-10-22: closest is Tensorlake's Pro-plan rate at 1.03× on 8 vCPU ·
// 32 GB). Do not add a size without re-running that check: above ~5.3 GB of
// RAM per vCPU, Tensorlake Pro's cheaper RAM wins; above ~23 GB/vCPU so does
// Cloudflare's.

import { useMemo, useState } from 'react';

const H = 730; // hours in an average month: prorates a $/GB·month disk rate per running hour

type Rates = { cpu: number; ram: number; disk: number; diskFree?: number };
type Provider = { name: string; rates?: Rates; price?: (cpu: number, ram: number, disk: number) => number; url?: string; note: string; us?: boolean };

const perHour = (r: Rates, cpu: number, ram: number, disk: number) =>
  r.cpu * cpu + r.ram * ram + (r.disk / H) * Math.max(0, disk - (r.diskFree ?? 0));

const PROVIDERS: Provider[] = [
  { name: 'Platinum', us: true, rates: { cpu: 0.0324, ram: 0.0108, disk: 0.0526 }, note: '9 µ$/vCPU·s, 3 µ$/GiB·s, 72 µ$/GB·h, billed by the second.' },
  { name: 'E2B', rates: { cpu: 0.0504, ram: 0.0162, disk: 0, diskFree: 10 }, url: 'https://e2b.dev/pricing',
    note: 'Storage beyond the free 10 GiB is unpublished; modelled at $0.' },
  { name: 'Daytona', rates: { cpu: 0.0504, ram: 0.0162, disk: 0.0788, diskFree: 5 }, url: 'https://www.daytona.io/pricing',
    note: 'Disk metered at $0.000108/GiB·h.' },
  { name: 'Modal', rates: { cpu: 0.071, ram: 0.024, disk: 0.09, diskFree: 1024 }, url: 'https://modal.com/pricing',
    note: 'Sandbox tier (about 3× the Function tier); first 1 TiB of volumes free.' },
  { name: 'AWS MicroVMs', rates: { cpu: 0.0997, ram: 0.0132, disk: 0.08 }, url: 'https://aws.amazon.com/lambda/pricing/',
    note: 'Lambda MicroVMs, us-east-1 ARM; disk is snapshot storage; per-event snapshot reads and writes excluded.' },
  { name: 'Vercel Sandbox', rates: { cpu: 0.128, ram: 0.0212, disk: 0.08, diskFree: 32 }, url: 'https://vercel.com/docs/sandbox/pricing',
    note: 'Active CPU at 100% utilisation; memory billed for the full duration; 32 GB disk included.' },
  { name: 'Fly Sprites', rates: { cpu: 0.07, ram: 0.04375, disk: 0.52 }, url: 'https://sprites.dev',
    note: 'Storage $0.02/GB·mo base plus $0.50/GB·mo hot NVMe while awake.' },
  { name: 'Cloudflare', rates: { cpu: 0.072, ram: 0.009, disk: 0.184 }, url: 'https://developers.cloudflare.com/containers/pricing/',
    note: 'Containers (what the Sandbox SDK runs on); active CPU at 100%; Workers Paid base fee excluded.' },
  { name: 'Tensorlake', rates: { cpu: 0.042, ram: 0.009, disk: 0.073 }, url: 'https://www.tensorlake.ai/pricing',
    note: 'Pro-plan rates, its lowest: $0.042/core·h active CPU, $0.009/GB·h, $0.0001/GB·h disk ($250/mo commitment excluded). Pay-as-you-go is $0.07, $0.015, $0.0002.' },
  { name: 'Freestyle', rates: { cpu: 0.04032, ram: 0.0129, disk: 0.0628 }, url: 'https://www.freestyle.sh/pricing',
    note: '$0.04032/vCPU·h, $0.0129/GiB·h, $0.000086/GiB·h storage; monthly included usage excluded.' },
  { name: 'CodeSandbox', rates: { cpu: 0.0446, ram: 0.0149, disk: 0 }, url: 'https://www.together.ai/pricing',
    note: 'Now Together Code Sandbox: $0.0446/vCPU·h, $0.0149/GiB·h; sandbox disk unpriced, modelled at $0.' },
  { name: 'Blaxel',
    // billed per GB of memory only; CPU comes with memory (8 GB → 4 cores,
    // 16 GB → 6), so a size costs the memory it needs for its cores, min 2 GB
    price: (cpu, ram) => 0.0414 * Math.max(ram, cpu <= 4 ? 2 * cpu : 16, 2),
    url: 'https://blaxel.ai/pricing',
    note: '$0.0000115/GB·s of memory, CPU included (8 GB → 4 cores, 16 GB → 6); priced at the memory each size needs; disk not billed while running.' },
  { name: 'Runloop', rates: { cpu: 0.108, ram: 0.0252, disk: 0.25, diskFree: 100 }, url: 'https://www.runloop.ai/pricing',
    note: '$0.108/CPU·h, $0.0252/GB·h, $0.00034236/GB·h storage; 100 GB free on Basic.' },
  { name: 'Railway', rates: { cpu: 0.0694, ram: 0.0694, disk: 0 }, url: 'https://railway.com/pricing',
    note: 'Sandbox rates: $0.00001929/vCPU·s and /GB·s; sandbox disk unpriced, modelled at $0.' },
];

const SIZES = [
  { cpu: 1, ram: 2 }, { cpu: 2, ram: 4 }, { cpu: 2, ram: 8 }, { cpu: 4, ram: 8 }, { cpu: 4, ram: 16 }, { cpu: 8, ram: 16 }, { cpu: 8, ram: 32 },
];
const DISKS = [5, 10, 20, 50];
const HOURS = [1, 8, 40, 160, 730];
const PRESETS = [
  { name: 'Coding agent', size: 1, disk: 10, fleet: 1_000, hours: 40, note: 'A harness per task' },
  { name: 'Eval fleet', size: 0, disk: 5, fleet: 100_000, hours: 1, note: 'Forked from one snapshot' },
  { name: 'Data agent', size: 4, disk: 50, fleet: 100, hours: 160, note: 'Big memory, long runs' },
];

const usd = (n: number) => (n >= 100 ? '$' + Math.round(n).toLocaleString('en-US') : '$' + n.toFixed(2));
const fleetFromSlider = (x: number) => {
  const v = Math.pow(10, x);
  const mag = Math.pow(10, Math.max(0, Math.floor(Math.log10(v)) - 1));
  return Math.max(1, Math.round(v / mag) * mag);
};

function Seg<T>({ label, opts, value, onChange, fmt }: { label: string; opts: T[]; value: T; onChange: (v: T) => void; fmt: (v: T) => string }) {
  return (
    <div className="fp-seg">
      <span className="fp-k">{label}</span>
      <div className="fp-opts">
        {opts.map((o, i) => (
          <button key={i} type="button" data-on={o === value ? '1' : '0'} onClick={() => onChange(o)}>{fmt(o)}</button>
        ))}
      </div>
    </div>
  );
}

export default function FleetPricing() {
  const [preset, setPreset] = useState<number | null>(0);
  const [size, setSize] = useState(SIZES[PRESETS[0].size]);
  const [disk, setDisk] = useState(PRESETS[0].disk);
  const [slider, setSlider] = useState(Math.log10(PRESETS[0].fleet));
  const [hours, setHours] = useState(PRESETS[0].hours);
  const fleet = fleetFromSlider(slider);

  const pick = (i: number) => {
    const p = PRESETS[i];
    setPreset(i); setSize(SIZES[p.size]); setDisk(p.disk); setSlider(Math.log10(p.fleet)); setHours(p.hours);
  };
  const custom = <T,>(set: (v: T) => void) => (v: T) => { setPreset(null); set(v); };

  const rows = useMemo(() => PROVIDERS.map((p) => {
    const h = p.price ? p.price(size.cpu, size.ram, disk) : perHour(p.rates!, size.cpu, size.ram, disk);
    return { p, h, month: h * fleet * hours };
  }).sort((a, b) => a.month - b.month), [size, disk, fleet, hours]);
  const ours = rows.find((r) => r.p.us)!;
  const next = rows.find((r) => !r.p.us)!;
  const max = rows[rows.length - 1].month;

  return (
    <div className="fp">
      <div className="fp-l">
        <div className="fp-presets">
          {PRESETS.map((p, i) => (
            <button key={p.name} type="button" data-on={preset === i ? '1' : '0'} onClick={() => pick(i)}>
              <span className="nm">{p.name}</span>
              <span className="sp">{SIZES[p.size].cpu} vCPU · {SIZES[p.size].ram} GB · {p.fleet.toLocaleString('en-US')} × {p.hours} h</span>
            </button>
          ))}
        </div>

        <div className="fp-seg">
          <span className="fp-k">Sandboxes running at once <b>{fleet.toLocaleString('en-US')}</b></span>
          <input className="fp-range" type="range" min={0} max={5} step={0.01} value={slider}
            onChange={(e) => { setPreset(null); setSlider(Number(e.target.value)); }} aria-label="Sandboxes running at once" />
          <div className="fp-ticks"><span>1</span><span>10</span><span>100</span><span>1k</span><span>10k</span><span>100k</span></div>
        </div>
        <Seg label="Hours each runs, per month" opts={HOURS} value={hours} onChange={custom(setHours)} fmt={(h) => `${h} h`} />
        <Seg label="Each sandbox" opts={SIZES} value={size} onChange={custom(setSize)} fmt={(s) => `${s.cpu} · ${s.ram} GB`} />
        <Seg label="Disk each" opts={DISKS} value={disk} onChange={custom(setDisk)} fmt={(d) => `${d} GB`} />

        <div className="fp-total">
          <span className="doto">{usd(ours.month)}</span><span className="per">/ month on Platinum</span>
        </div>
        <div className="fp-save">
          <b>{(next.month / ours.month).toFixed(2)}×</b> cheaper than the next cheapest ({next.p.name}, {usd(next.month)})
        </div>
        <div className="fp-formula">
          {fleet.toLocaleString('en-US')} × {hours} h × ${ours.h.toFixed(4)}/h ({size.cpu} vCPU · {size.ram} GB · {disk} GB disk)
        </div>
      </div>

      <div className="fp-r">
        <div className="fp-bars" role="list" aria-label="Monthly cost by provider">
          {rows.map((r) => (
            <div key={r.p.name} className="fp-bar" data-us={r.p.us ? '1' : '0'} role="listitem">
              <span className="nm">{r.p.name}</span>
              <span className="track"><span className="fill" style={{ width: `${Math.max(1.2, (r.month / max) * 100)}%` }} /></span>
              <span className="v">{usd(r.month)}</span>
              <span className="x">{r.p.us ? '—' : `${(r.month / ours.month).toFixed(1)}×`}</span>
            </div>
          ))}
        </div>
        <p className="fp-basis">
          Each provider&apos;s own published list rates, on one basis: vCPU, RAM and disk billed per running hour, CPU at
          100% utilisation, disk prorated from $/GB·month. Base fees, included allowances, egress and free credits excluded.
          Cheaper than every provider listed in every configuration on this calculator.
        </p>
        <table className="fp-units">
          <thead><tr><th>Platinum rate</th><th>Per second</th><th>Per hour</th></tr></thead>
          <tbody>
            <tr><td>vCPU</td><td>9 µ$</td><td>$0.0324</td></tr>
            <tr><td>Memory, per GiB</td><td>3 µ$</td><td>$0.0108</td></tr>
            <tr><td>Disk, per GB</td><td>—</td><td>$0.000072</td></tr>
          </tbody>
        </table>
        <details className="fp-src">
          <summary>Sources and notes ({PROVIDERS.length - 1} providers)</summary>
          <ol>
            {PROVIDERS.filter((p) => !p.us).map((p) => (
              <li key={p.name}><a href={p.url} target="_blank" rel="noreferrer">{p.name}</a>: {p.note}</li>
            ))}
          </ol>
          <p>Rates for E2B through Cloudflare observed 2026-07-23; Tensorlake through Railway observed 2026-10-22.</p>
        </details>
      </div>
    </div>
  );
}
