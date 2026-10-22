// How Platinum prices compute. Sources: docs/billing.md (what is billed per
// state, credits, limits, zero balance); apps/api/src/config.ts pricing
// defaults (9 µ$/vCPU·s, 3 µ$/GiB·s, 72 µ$/GB·h, archived 36 µ$/GB·h);
// app/_landing/economics.tsx for competitor list rates (observed 2026-07-23)
// and the comparison basis. The fleet numbers are computed from those rates.

import { Call, Code, H2 } from './prose';

const FLEET: [string, string, string, string][] = [
  ['Platinum', '$0.1087', '$1,631', '1.00×'],
  ['E2B', '$0.1656', '$2,484', '1.52×'],
  ['Daytona', '$0.1661', '$2,492', '1.53×'],
  ['Cloudflare Containers', '$0.1825', '$2,738', '1.68×'],
  ['Modal (Sandbox)', '$0.2380', '$3,570', '2.19×'],
  ['AWS Lambda MicroVMs', '$0.2533', '$3,799', '2.33×'],
  ['Fly Sprites', '$0.3221', '$4,832', '2.96×'],
  ['Vercel Sandbox', '$0.3408', '$5,112', '3.13×'],
];

export default function Pricing() {
  return (
    <>
      <H2 id="units">Three units, one bill</H2>
      <p>
        Platinum prices a sandbox the way a computer actually costs money: by the processor time it holds, the memory it holds, and
        the disk it keeps. There is no per-sandbox fee, no per-create fee and no minimum size. The list rates are whole micro-dollars
        per unit:
      </p>
      <div className="tbl"><table>
        <thead><tr><th>Unit</th><th>Rate</th><th>Same rate, per hour or month</th></tr></thead>
        <tbody>
          <tr><td>vCPU</td><td className="num">9 µ$ per vCPU-second</td><td className="num">$0.0324 per vCPU-hour</td></tr>
          <tr><td>Memory</td><td className="num">3 µ$ per GiB-second</td><td className="num">$0.0108 per GiB-hour</td></tr>
          <tr><td>Sandbox disk</td><td className="num">72 µ$ per GB-hour</td><td className="num">≈ $0.0526 per GB-month</td></tr>
          <tr><td>Archived disk</td><td className="num">36 µ$ per GB-hour</td><td className="num">≈ $0.0263 per GB-month</td></tr>
        </tbody>
      </table></div>
      <p>
        Usage is sampled every 60 seconds and priced at those per-second rates. Disk is metered when storage billing is enabled for a
        deployment, and an archived sandbox’s disk is metered at half the stopped rate because it has left the host’s NVMe for
        object storage. Volumes are priced per GiB-hour of data they store. Everything draws down one prepaid balance, on one bill,
        next to inference.
      </p>
      <Call title="Why these numbers">The rates were set one third under the per-second list rates of the sandbox clouds most teams compare us to. They are configuration, not code: an operator can change them without a deploy, and settled usage always keeps the price it was settled at.</Call>

      <H2 id="states">What each state costs</H2>
      <p>The state of a sandbox decides which meters run. Compute stops the moment a sandbox stops:</p>
      <div className="tbl"><table>
        <thead><tr><th>State</th><th>CPU</th><th>Memory</th><th>Disk</th></tr></thead>
        <tbody>
          <tr><td><code>running</code></td><td>billed</td><td>billed</td><td>billed when storage billing is on</td></tr>
          <tr><td><code>stopped</code></td><td>—</td><td>—</td><td>billed when storage billing is on</td></tr>
          <tr><td><code>archived</code></td><td>—</td><td>—</td><td>archived rate</td></tr>
          <tr><td><code>deleted</code></td><td>—</td><td>—</td><td>—</td></tr>
        </tbody>
      </table></div>
      <p>
        So a stopped sandbox costs at most its disk. Ten gigabytes kept for a 30-day month is about $0.52 stopped, or about $0.26
        archived. The control you have over idle cost is <code>auto_stop_minutes</code> on the sandbox, plus archiving for boxes you
        want back in days rather than seconds.
      </p>
      <Code label="Stop idle boxes on their own" lang="bash">{`
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"template": "pt-base", "auto_stop_minutes": 10}'

pt api /v1/billing/usage --query "group=sandbox"   # spend per sandbox
`}</Code>

      <H2 id="example">A worked fleet</H2>
      <p>
        Take a fleet that looks like most agent workloads we see: <strong>1,000 sandboxes</strong>, each <strong>2 vCPU, 4 GiB of
        memory and a 10 GB disk</strong>, each running <strong>30 minutes a day</strong> for a 30-day month. That is 15,000
        sandbox-hours of compute.
      </p>
      <p>One running hour of one box costs:</p>
      <Code label="Per running hour" lang="text">{`
  2 vCPU  × $0.0324   = $0.0648
  4 GiB   × $0.0108   = $0.0432
 10 GB    × $0.0526 / 730 h = $0.0007   (disk, prorated to the hour)
 ─────────────────────────────────────
                        $0.1087 per hour
`}</Code>
      <p>
        Multiplied by 15,000 hours, the fleet’s compute is about <strong>$1,631 a month</strong>. If the boxes are kept between runs
        rather than deleted, add their stopped disk: roughly $0.52 per box, or about $518 for the fleet; archive them and it halves.
      </p>

      <h3>A different shape: a few boxes that never sleep</h3>
      <p>
        Not every workload is a swarm. Take ten larger sandboxes, <strong>4 vCPU, 8 GiB and a 20 GB disk</strong>, used as persistent
        development machines. Left running around the clock (730 hours), each costs about <strong>$0.217 an hour, or $158.73 a
        month</strong>: about $1,587 for all ten. Used only eight hours on each of 22 working days and stopped in between, the same box
        costs about $38.27 in compute plus under a dollar of stopped disk, roughly a quarter of the always-on bill.
      </p>
      <p>
        The lesson is the one the per-second model is built around: the cheapest compute is compute that is not running. A stopped
        sandbox resumes with its memory where possible, so stopping is not a cold start the next morning.
      </p>

      <H2 id="compare">Against the other sandbox clouds</H2>
      <p>
        The same fleet on the same basis, using each provider’s published per-unit list rates. Compute and disk are billed per running
        hour for everyone; disk is each provider’s monthly rate prorated to the hours, after its free allowance. Base-plan fees,
        egress, per-request charges, region multipliers and free credits are excluded for everyone.
      </p>
      <div className="tbl"><table>
        <thead><tr><th>Provider</th><th>Per box-hour</th><th>Fleet / month</th><th>vs Platinum</th></tr></thead>
        <tbody>
          {FLEET.map(([n, h, m, x]) => (
            <tr key={n} className={n === 'Platinum' ? 'me' : undefined}><td>{n}</td><td className="num">{h}</td><td className="num">{m}</td><td className="num">{x}</td></tr>
          ))}
        </tbody>
      </table></div>
      <p>
        Rates were observed on each provider’s pricing page on 2026-07-23 and are kept in one place in our code with their sources.
        Where a provider bills only active CPU (Vercel, Cloudflare) the row shows full utilization, so the comparison is like for
        like; where a provider does not publish a storage overage rate (E2B beyond its free allowance) we model it as zero, so we never
        overstate a competitor’s cost.
      </p>

      <H2 id="credits">Credits, limits and zero balance</H2>
      <p>
        Billing is prepaid. New sign-ups get a one-time $10 trial credit; after that, owners and admins buy credits through a Stripe
        checkout and usage draws the balance down. Two kinds of cap sit on top:
      </p>
      <ul>
        <li><strong>An alert</strong> (<code>usage_alert_usd</code>) only warns, by email and an <code>org.usage_alert</code> webhook.</li>
        <li><strong>A limit</strong> (<code>usage_limit_usd</code> for the organization, <code>limit_usd</code> per member) warns at 50, 80 and 90% and blocks at 100%: spend-increasing calls return <code>402</code>, while reads, deletes and anything that reduces cost (stop, pause, archive) stay open.</li>
      </ul>
      <p>
        At a zero balance, new compute is refused with <code>402 insufficient_credits</code>, running sandboxes get a 60-minute grace
        period and are then stopped, never deleted, and their disks are kept. Nothing you built disappears because a card expired.
      </p>

      <H2 id="read">Reading the bill</H2>
      <p>
        Every number on the bill can be pulled apart. <code>GET /v1/billing/usage</code> rolls up the organization’s metered usage
        over the last 30 days by default; add <code>group=sandbox</code> for a per-sandbox breakdown ordered by spend, or
        <code> series=hour</code> or <code>series=day</code> for time buckets. For one sandbox, <code>GET /v1/sandboxes/:id/usage</code>
        answers directly.
      </p>
      <Code label="Who spent what" lang="bash">{`
pt api /v1/billing/usage --query "group=sandbox"
pt api /v1/billing/usage --query "series=day"
pt api /v1/sandboxes/$SBX/usage
`}</Code>
      <p>
        Spend alerts and limits also arrive as webhooks (<code>org.usage_alert</code>, <code>org.usage_limit_reached</code>), so the
        system that launches agents can be the system that notices a fleet getting expensive, and stop it before a person has to.
      </p>

      <H2 id="better">Where pricing can still improve</H2>
      <p>
        Cheaper than the field on list rates is a start, not a finish. These are the places we think the bill can still get fairer,
        written as directions we are working through rather than promises:
      </p>
      <ul>
        <li><strong>Idle CPU.</strong> A running sandbox pays for the vCPUs it holds, busy or not. Agents spend a lot of wall time waiting on a model. Pricing that tracks what a box actually uses, without the noisy-neighbour risk that pure active-CPU billing invites, is the biggest open question.</li>
        <li><strong>Memory headroom.</strong> The scheduler already sets a RAM allocation ratio per host pool. Where a pool can safely promise more memory than it holds, part of that saving belongs in the price.</li>
        <li><strong>Stopped and archived disk.</strong> Archived disk already costs half. Making archiving automatic and invisible for boxes that sit stopped for days would let most fleets pay the lower rate without thinking about it.</li>
        <li><strong>Shared bytes, stored once.</strong> A fleet that mounts the same files should not pay to store them a hundred thousand times. Chunk-level deduplication for volumes, rolling out now, points the bill at unique data.</li>
        <li><strong>Predictable fleets.</strong> Teams with steady, high-volume workloads want a committed rate rather than pure on-demand. That is a conversation we are happy to have today.</li>
      </ul>
      <p>
        Every usage row is visible per sandbox (<code>GET /v1/sandboxes/:id/usage</code>) and per organization, so you can check any of
        this against your own bill.
      </p>
    </>
  );
}
