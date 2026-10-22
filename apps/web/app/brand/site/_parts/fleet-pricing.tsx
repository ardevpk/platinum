'use client';

// Competitive pricing, kept to two questions: how big is each sandbox, and
// how many run at once. Each runs 160 h a month with a 10 GB disk (said in one
// line under the total); every provider's bill comes from its own published
// per-unit list rates. The five nearest providers show; the rest fold away.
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

// Four standard sizes (≤ 4 GB RAM per vCPU) and one disk: inside the range
// where the claim check below holds.
const SIZES = [{ cpu: 1, ram: 2 }, { cpu: 2, ram: 4 }, { cpu: 4, ram: 8 }, { cpu: 8, ram: 16 }];
const DISK = 10;
const HOURS = 160;
const SHOWN = 6;

const usd = (n: number) => (n >= 100 ? '$' + Math.round(n).toLocaleString('en-US') : '$' + n.toFixed(2));
const fleetFromSlider = (x: number) => {
  const v = Math.pow(10, x);
  const mag = Math.pow(10, Math.max(0, Math.floor(Math.log10(v)) - 1));
  return Math.max(1, Math.round(v / mag) * mag);
};

export default function FleetPricing() {
  const [size, setSize] = useState(SIZES[1]);
  const [slider, setSlider] = useState(3);
  const [all, setAll] = useState(false);
  const fleet = fleetFromSlider(slider);

  const rows = useMemo(() => PROVIDERS.map((p) => {
    const h = p.price ? p.price(size.cpu, size.ram, DISK) : perHour(p.rates!, size.cpu, size.ram, DISK);
    return { p, h, month: h * fleet * HOURS };
  }).sort((a, b) => a.month - b.month), [size, fleet]);
  const ours = rows.find((r) => r.p.us)!;
  const next = rows.find((r) => !r.p.us)!;
  const max = rows[rows.length - 1].month;
  const shown = all ? rows : rows.slice(0, SHOWN);

  return (
    <div className="fp">
      <div className="fp-l">
        <div className="fp-seg">
          <span className="fp-k">Each sandbox</span>
          <div className="fp-opts">
            {SIZES.map((o) => (
              <button key={o.cpu} type="button" data-on={o === size ? '1' : '0'} onClick={() => setSize(o)}>{o.cpu} vCPU · {o.ram} GB</button>
            ))}
          </div>
        </div>
        <div className="fp-seg">
          <span className="fp-k">Running at once <b>{fleet.toLocaleString('en-US')}</b></span>
          <input className="fp-range" type="range" min={0} max={5} step={0.01} value={slider}
            onChange={(e) => setSlider(Number(e.target.value))} aria-label="Sandboxes running at once" />
          <div className="fp-ticks"><span>1</span><span>10</span><span>100</span><span>1k</span><span>10k</span><span>100k</span></div>
        </div>

        <div className="fp-total">
          <span className="doto">{usd(ours.month)}</span><span className="per">/ month on Platinum</span>
        </div>
        <div className="fp-save">
          <b>{(next.month / ours.month).toFixed(2)}×</b> cheaper than the next cheapest ({next.p.name}, {usd(next.month)})
        </div>
        <div className="fp-formula">
          {HOURS} h a month each · {DISK} GB disk · 9 µ$/vCPU·s · 3 µ$/GiB·s · billed by the second
        </div>
      </div>

      <div className="fp-r">
        <div className="fp-bars" role="list" aria-label="Monthly cost by provider">
          {shown.map((r) => (
            <div key={r.p.name} className="fp-bar" data-us={r.p.us ? '1' : '0'} role="listitem">
              <span className="nm">{r.p.name}</span>
              <span className="track"><span className="fill" style={{ width: `${Math.max(1.2, (r.month / max) * 100)}%` }} /></span>
              <span className="v">{usd(r.month)}</span>
              <span className="x">{r.p.us ? '—' : `${(r.month / ours.month).toFixed(1)}×`}</span>
            </div>
          ))}
        </div>
        <button type="button" className="fp-more" onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show all ${rows.length - 1} providers`} <span aria-hidden>{all ? '−' : '+'}</span>
        </button>
        <details className="fp-src">
          <summary>How we compare · sources</summary>
          <p>
            Each provider&apos;s own published list rates, on one basis: vCPU, RAM and disk billed per running hour, CPU at 100%
            utilisation, disk prorated from $/GB·month. Base fees, included allowances, egress and free credits excluded.
            Platinum is cheaper than every provider listed, at every size here.
          </p>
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
