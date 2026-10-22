'use client';

// Competitive pricing for a fleet: pick how many sandboxes run at once, how
// long each runs a month and its size; every provider's monthly bill is
// computed from its published per-unit list rates. The rates, sources and
// notes are copied from app/_landing/economics.tsx (researched 2026-07-23)
// and must stay in sync with it; the billing basis is the same: vCPU, RAM
// and disk all billed per running hour, disk prorated from $/GB·month.

import { useState } from 'react';

const HOURS_PER_MONTH = 730;
const DISK_GB = 10;

type Rates = { cpu: number; ram: number; disk: number; diskFree?: number };
type Provider = { name: string; rates: Rates; url?: string; note?: string; us?: boolean };

const PROVIDERS: Provider[] = [
  { name: 'Platinum', rates: { cpu: 0.0324, ram: 0.0108, disk: 0.0526 }, us: true },
  { name: 'E2B', rates: { cpu: 0.0504, ram: 0.0162, disk: 0, diskFree: 10 }, url: 'https://e2b.dev/pricing',
    note: 'Storage beyond the free 10 GiB is unpublished; modelled at $0, never overstating a competitor.' },
  { name: 'Daytona', rates: { cpu: 0.0504, ram: 0.0162, disk: 0.0788, diskFree: 5 }, url: 'https://www.daytona.io/pricing',
    note: 'Disk metered at $0.000108/GiB·h.' },
  { name: 'Modal', rates: { cpu: 0.071, ram: 0.024, disk: 0.09, diskFree: 1024 }, url: 'https://modal.com/pricing',
    note: 'Sandbox tier (about 3× the Function tier); first 1 TiB of volumes free.' },
  { name: 'Vercel Sandbox', rates: { cpu: 0.128, ram: 0.0212, disk: 0.08, diskFree: 32 }, url: 'https://vercel.com/docs/sandbox/pricing',
    note: 'Active CPU shown at 100% utilisation; memory billed for the full duration.' },
];

const FLEET = [10, 100, 1_000, 10_000, 100_000];
const HOURS = [1, 8, 40, 160, 730];
const SIZES = [{ cpu: 1, ram: 2 }, { cpu: 2, ram: 4 }, { cpu: 4, ram: 8 }, { cpu: 8, ram: 16 }];

const hourly = (r: Rates, cpu: number, ram: number) =>
  r.cpu * cpu + r.ram * ram + (r.disk / HOURS_PER_MONTH) * Math.max(0, DISK_GB - (r.diskFree ?? 0));

const fmtN = (n: number) => (n >= 1000 ? `${n / 1000}k` : String(n));
const usd = (n: number) => '$' + Math.round(n).toLocaleString('en-US');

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
  const [fleet, setFleet] = useState(10_000);
  const [hours, setHours] = useState(40);
  const [size, setSize] = useState(SIZES[1]);

  const rows = PROVIDERS.map((p) => ({ p, h: hourly(p.rates, size.cpu, size.ram) }))
    .map((r) => ({ ...r, month: r.h * fleet * hours }));
  const ours = rows.find((r) => r.p.us)!;
  const max = Math.max(...rows.map((r) => r.month));
  const sorted = [...rows].sort((a, b) => a.month - b.month);

  return (
    <div className="fp">
      <div className="fp-l">
        <Seg label="Sandboxes at once" opts={FLEET} value={fleet} onChange={setFleet} fmt={fmtN} />
        <Seg label="Hours each, per month" opts={HOURS} value={hours} onChange={setHours} fmt={(h) => `${h} h`} />
        <Seg label="Each sandbox" opts={SIZES} value={size} onChange={setSize} fmt={(s) => `${s.cpu} vCPU · ${s.ram} GB`} />
        <div className="fp-total">
          <span className="doto">{usd(ours.month)}</span><span className="per">/ month</span>
        </div>
        <div className="fp-formula">
          {fleet.toLocaleString('en-US')} sandboxes × {hours} h × ${ours.h.toFixed(4)}/h · {DISK_GB} GB disk each
        </div>
        <table className="fp-table">
          <thead><tr><th>Size</th><th>vCPU</th><th>RAM</th><th>$/hour</th><th>$/month at 730 h</th></tr></thead>
          <tbody>
            {SIZES.map((s) => {
              const h = hourly(PROVIDERS[0].rates, s.cpu, s.ram);
              return (
                <tr key={s.cpu} data-on={s === size ? '1' : '0'} onClick={() => setSize(s)}>
                  <td>{s.cpu === 1 ? 'small' : s.cpu === 2 ? 'default' : s.cpu === 4 ? 'large' : 'xlarge'}</td>
                  <td>{s.cpu}</td><td>{s.ram} GB</td><td>${h.toFixed(4)}</td><td>${(h * HOURS_PER_MONTH).toFixed(2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="fp-fine">Billed by the second · disk prorated to running hours</div>
      </div>

      <div className="fp-r">
        <div className="fp-bars">
          {sorted.map((r) => (
            <div key={r.p.name} className="fp-bar" data-us={r.p.us ? '1' : '0'}>
              <span className="nm">{r.p.name}{r.p.url && <sup>{PROVIDERS.indexOf(r.p)}</sup>}</span>
              <span className="track"><span className="fill" style={{ width: `${Math.max(1.5, (r.month / max) * 100)}%` }} /></span>
              <span className="v">{usd(r.month)}</span>
              <span className="x">{r.p.us ? '' : `${(r.month / ours.month).toFixed(1)}×`}</span>
            </div>
          ))}
        </div>
        <ol className="fp-src">
          {PROVIDERS.filter((p) => p.url).map((p) => (
            <li key={p.name}><a href={p.url} target="_blank" rel="noreferrer">{p.name}</a>{p.note ? `: ${p.note}` : ''}</li>
          ))}
        </ol>
        <p className="fp-basis">
          Per-unit on-demand list rates as published, same basis for everyone: vCPU, RAM and disk billed per running hour.
          Base-plan fees, egress, per-request charges and free credits excluded.
        </p>
      </div>
    </div>
  );
}
