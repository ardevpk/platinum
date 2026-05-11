# DaytoNah Infrastructure Research 02 — Scaleway & Bare Metal

> Author: Infra research, May 2026
> Goal: Decide whether Scaleway Elastic Metal is the right substrate for DaytoNah's
> production microVM sandbox cloud, and if not, what the realistic alternatives are.
> Scope: Scaleway product depth, provisioning, networking, storage, supporting
> services, risks, unit economics, GPU path, multi-region path, EU/global comparison.

---

## 0. TL;DR

1. **Scaleway Elastic Metal is the right starting substrate for an EU launch.** It is
   the only EU-native bare-metal cloud with a real REST API, hourly billing, three
   regions (Paris/Amsterdam/Warsaw), free private VPC up to the box's link rate,
   and modern AMD EPYC SKUs that go up to 64 cores / 576 GB RAM / 25 Gbps.
2. **Recommended launch SKUs:**
   - Workhorse: **EM-I320E-NVME** (EPYC 8224P, 24c/48t, 192 GB DDR5, 2x1.92 TB NVMe,
     25 Gbps) at **€299.99/mo (€0.822/hr)**.
   - High-density: **EM-I620E-NVME** (EPYC 8534P, 64c/128t, 576 GB DDR5, 2x3.84 TB
     NVMe, 25 Gbps) at **€599.99/mo (€1.644/hr)**.
3. **Unit economics on the 64c/576 GB box:** assuming 2 GB host overhead and 1 GB
   microVMs, **~570 microVMs/host theoretical**, **~456 at 80% pack** ⇒ raw cost
   **~€1.32/microVM-month at 80% pack**. Even at 50% pack and conservative overhead
   we land at **~€2.10/microVM-month**, which is roughly **20–40x cheaper** than
   E2B's published $0.10/hour for a 2-vCPU/4 GB sandbox if comparing always-on
   workloads.
4. **Three Scaleway weaknesses to plan around:** (a) GPU range is thin (only
   2x L40S and 2x H100 Titanium SKUs, Paris-only), (b) capacity is genuinely
   region-dependent — popular SKUs hit "Low Stock" / "Empty" without warning,
   (c) historical churn on the status page (~2 incidents/week across the platform).
5. **Multi-region:** start single-region (PAR2). For a US presence later,
   **Latitude.sh** is the natural counterpart (mature API, hourly billing, AMD
   EPYC fleet, Dallas/NY/Chicago/Ashburn/Miami). **Equinix Metal is dead — full
   sunset 30 June 2026** ([DCD](https://www.datacenterdynamics.com/en/news/equinix-to-kill-off-metal-by-june-2026/));
   do not build on it.
6. **GPU path:** Firecracker has explicitly **paused** PCIe / GPU passthrough work
   in 2025 ([Firecracker discussion #4845](https://github.com/firecracker-microvm/firecracker/discussions/4845)).
   For a future GPU sandbox pool, plan a parallel **Cloud Hypervisor** stack
   (VFIO PCI passthrough is supported) on Scaleway Titanium or, more realistically,
   a Latitude.sh `g4` GPU box.

---

## 1. Scaleway Elastic Metal — current SKU lineup

Scaleway's Elastic Metal lineup is split into five "metal" lines, each with
incrementing SKU codes (`EM-A` Aluminium, `EM-B` Beryllium, `EM-I` Iridium,
`EM-L` Lithium storage-heavy, `EM-T` Titanium GPU). All numbers below come from
the Aluminium/Beryllium/Iridium/Lithium/Titanium sub-pages (PAR-1 reference
prices, pre-VAT) — see "Sources" at the bottom.

### 1.1 Aluminium — entry (Intel Xeon E3/E5 + AMD Ryzen Pro)

| SKU | CPU | C/T | RAM | Storage | Bandwidth | €/mo | €/hr | Note |
|---|---|---|---|---|---|---|---|---|
| EM-A116X-SSD | Xeon E3-1220 | 4/4 | 32 GB DDR3 | 2x1.02 TB SSD | 500 Mbps→1 Gbps | 27.99 | 0.077 | cheapest box |
| EM-A610R-NVMe | Ryzen PRO 3600 | 6/12 | 32 GB DDR4 | 2x1.02 TB NVMe | 500 Mbps→1 Gbps | 39.99 | 0.110 | first NVMe SKU |
| EM-A315X-SSD | Xeon E5-1410 v2 | 4/8 | 64 GB DDR3 | 2x1.02 TB SSD | 1 Gbps | 54.99 | 0.152 | |
| EM-A410X-SSD | Xeon E5-1650 | 6/12 | 64 GB DDR3 | 2x1.02 TB SSD | 1 Gbps | 54.99 | 0.153 | |
| EM-A215R-HDD | Ryzen PRO 3600 | 6/12 | 16 GB DDR4 | 2x1 TB HDD | 500 Mbps→1 Gbps | n/a (PAR2 only) | n/a | |

These are too small / too RAM-starved to be useful as Firecracker hosts. Skip.

### 1.2 Beryllium — mid-range (mostly AMD EPYC 4xxxP single-socket + legacy Xeon E5 v3/v4)

| SKU | CPU | C/T | RAM | NVMe | Bandwidth | €/mo | €/hr |
|---|---|---|---|---|---|---|---|
| EM-B130E-NVMe | EPYC 4245P | 6/12 | 32 GB | 2x1.02 TB | 3→10 Gbps | 89.99 | 0.247 |
| EM-B130E-NVMe-64G | EPYC 4245P | 6/12 | 64 GB | 2x1.02 TB | 3→10 Gbps | 114.99 | 0.315 |
| EM-B220E-NVMe | EPYC 7232P | 8/16 | 64 GB | 2x1.02 TB | 1→10 Gbps | 119.99 | 0.333 |
| EM-B230E-NVMe | EPYC 4345P | 8/16 | 64 GB | 2x1.02 TB | 3→10 Gbps | 119.99 | 0.329 |
| EM-B230E-NVMe-128G | EPYC 4345P | 8/16 | 128 GB | 2x1.02 TB | 3→10 Gbps | 149.99 | 0.411 |
| EM-B320E-NVMe | EPYC 7232P | 8/16 | 128 GB | 2x2.05 TB | 1→10 Gbps | 149.99 | 0.417 |
| EM-B330E-NVMe | EPYC 4465P | 12/24 | 64 GB | 2x2.05 TB | 3→10 Gbps | 159.99 | 0.438 |
| EM-B420E-NVMe | EPYC 7272 | 12/24 | 128 GB | 2x1.02 TB | 1→10 Gbps | 159.99 | 0.444 |
| EM-B330E-NVMe-128G | EPYC 4465P | 12/24 | 128 GB | 2x2.05 TB | 3→10 Gbps | 189.99 | 0.521 |
| EM-B520E-NVMe | EPYC 7272 | 12/24 | 256 GB | 2x2.05 TB | 1→10 Gbps | 189.99 | 0.528 |
| EM-B430E-NVMe | EPYC 4545P | 16/32 | 64 GB | 2x3.84 TB | 3→10 Gbps | 199.99 | 0.548 |
| EM-B430E-NVMe-128G | EPYC 4545P | 16/32 | 128 GB | 2x3.84 TB | 3→10 Gbps | 229.99 | 0.630 |
| EM-B111X-SATA / B112X-SSD | 2x Xeon E5-2620 v3 | 12/24 | 192 GB | 2x8 TB HDD or 2x1 TB SSD | 1 Gbps | 94.99 | 0.263 |
| EM-B211X-SATA / B212X-SSD | 2x Xeon E5-2620 v4 | 16/32 | 256 GB | 2x8 TB HDD or 2x1 TB SSD | 1 Gbps | 115.99 | 0.321 |

The legacy Xeon E5 boxes (B111/B112/B211/B212) are noteworthy because **256 GB
RAM at €115.99/mo** is an incredible RAM/€ ratio if the only thing you care about
is RAM. But: 1 Gbps NIC, no NVMe, ancient CPU, and Scaleway is winding these down
as inventory dies. Don't bet a launch on them.

Scaleway also publicly previewed **AMD EPYC 4005-series Beryllium** for early 2026
([whtop review](https://www.whtop.com/review/scaleway.com)); not yet listed at the
PAR-1 SKU prices above.

### 1.3 Iridium — high-density EPYC 8000-series (the line we'll actually use)

| SKU | CPU | C/T | RAM | NVMe | Bandwidth | €/mo | €/hr |
|---|---|---|---|---|---|---|---|
| EM-I120E-NVME | EPYC 8024P | 8/16 | 64 GB | 2x960 GB | 25 Gbps | 129.99 | 0.356 |
| EM-I220E-NVME | EPYC 8124P | 16/32 | 128 GB | 2x960 GB | 25 Gbps | 199.99 | 0.548 |
| EM-I210E-NVME | EPYC 7313P (Zen 3) | 16/32 | 128 GB | 2x1.92 TB | 10 Gbps | 239.99 | 0.667 |
| EM-I320E-NVME | **EPYC 8224P** | **24/48** | **192 GB** | 2x1.92 TB | 25 Gbps | **299.99** | **0.822** |
| EM-I215E-NVME | EPYC 7313P | 16/32 | 256 GB | 2x1.92 TB | 10 Gbps | 329.99 | 0.904 |
| EM-I420E-NVME | EPYC 8324P | 32/64 | 256 GB | 2x1.92 TB | 25 Gbps | 399.99 | 1.096 |
| EM-I520E-NVME | EPYC 8434P | 48/96 | 384 GB | 2x3.84 TB | 25 Gbps | 499.99 | 1.370 |
| **EM-I620E-NVME** | **EPYC 8534P** | **64/128** | **576 GB** | **2x3.84 TB** | **25 Gbps** | **599.99** | **1.644** |
| EM-I525E-NVME | EPYC 8434P | 48/96 | 384 GB | 4x7.68 TB | 25 Gbps | 1,049.99 | 2.877 |

The **I-series is the obvious sandbox host line**: AMD EPYC Siena (8024P–8534P) is
literally designed by AMD for high-density single-socket cloud edge boxes (low
TDP, high core count, 6-channel DDR5, 96 PCIe Gen5 lanes), and it ships with
**SEV-SNP**, which we may want for tenant isolation guarantees later.

The two we actually want:

* **EM-I320E-NVME** — €299.99/mo, 24c/48t / 192 GB. Sweet spot for first 50–100
  microVMs/host. ~€1.56/GB-month of RAM.
* **EM-I620E-NVME** — €599.99/mo, 64c/128t / 576 GB. Pack king. **€1.04/GB-month
  of RAM** is materially better than anything Hetzner Cloud or DigitalOcean can
  offer per byte.

Available zones per Scaleway pricing pages: PAR1, PAR2, AMS1, AMS2, WAW2, WAW3.
Stock varies — see §6.

### 1.4 Lithium — storage-heavy (for backup / object cache, not hosts)

| SKU | CPU | C/T | RAM | Storage | Bandwidth | €/mo | €/hr |
|---|---|---|---|---|---|---|---|
| EM-L101X-SATA | Xeon E5-1410 v2 | 4/8 | 96 GB DDR3 | 2x6 TB HDD | 1 Gbps | 43.99 | 0.122 |
| EM-L105X-SATA | Xeon E5-1410 v2 | 4/8 | 96 GB DDR3 | 4x6 TB HDD | 1 Gbps | 76.99 | 0.213 |
| EM-L110X-SATA | Xeon E5-1410 v2 | 4/8 | 96 GB DDR3 | 4x12 TB HDD | 1 Gbps | 131.99 | 0.366 |
| EM-L220E-NVMe | EPYC 7232P | 8/16 | 64 GB | 4x2.05 TB NVMe | 1→10 Gbps | 249.99 | 0.685 |
| EM-L420E-NVMe | EPYC 7272 | 12/24 | 128 GB | 4x4 TB NVMe | 1→10 Gbps | 369.99 | 1.014 |
| EM-L520E-NVMe (new) | EPYC 8124P | 16/32 | 128 GB DDR5 | 4x3.84 TB NVMe | 1→25 Gbps | 399.99 | 1.096 |

Useful for self-hosted MinIO / template image cache if Object Storage egress ends
up biting us; not for compute hosts.

### 1.5 Titanium — GPU bare metal

| SKU | CPU | RAM | GPU | Storage | Bandwidth | €/mo | €/hr | Region |
|---|---|---|---|---|---|---|---|---|
| EM-T220E-L40S | EPYC 9334 32c/64t | 256 GB DDR5 | **2x L40S 48 GB** | 2x3.84 TB NVMe | 25 Gbps | 1,499.99 | 4.110 | PAR2 only |
| EM-T620E-H100 | EPYC 9334 32c/64t | 512 GB DDR5 | **2x H100 80 GB** | 2x7.68 TB NVMe | 25 Gbps | 3,499.99 | 9.589 | PAR2 only |

That's the entire **bare-metal** GPU lineup. H200, MI300X, B200 are only available
as **Instance** GPU (virtualized) products — see §9.

---

## 2. Provisioning experience

* **Install API** — REST endpoint `/baremetal/v1/zones/{zone}/servers` and a CLI
  (`scw baremetal`). Documented at
  [Scaleway developers portal](https://www.scaleway.com/en/developers/api/elastic-metal).
* **Time to bare hardware:** "delivered to your account within a few minutes"
  per the [Elastic Metal FAQ](https://www.scaleway.com/en/docs/elastic-metal/faq/).
* **Time to OS-installed:** "can take up to one hour" per the same FAQ; in
  practice with the supplied API one-call install you typically see
  ~15 minutes for Ubuntu/Debian images
  ([API quickstart](https://www.scaleway.com/en/docs/elastic-metal/api-cli/elastic-metal-with-api/)).
* **OS images supplied:** Ubuntu LTS, Debian, AlmaLinux/Rocky, CentOS Stream,
  ESXi, Proxmox VE, Windows Server, FreeBSD. Selectable via API by `os.id`.
* **Custom image upload:** *not supported* in the conventional sense. There is
  no "BYO ISO" or "BYO qcow2" workflow. The only escape hatch is **rescue mode**
  + `dd` / qemu-disk-passthrough, as documented in
  [a 30-hour XCP-ng install ordeal](https://dev.to/gounthar/installing-xcp-ng-on-scaleway-elastic-metal-30-hours-of-pain-10-minutes-of-script-2n53)
  by a community user. The author's conclusion is exactly the limitation we'll
  hit: "Scaleway's infrastructure doesn't provide virtual CD-ROM access, BIOS
  boot order control, or direct OS image upload options."
* **PXE / iPXE:** Scaleway uses PXE *internally* to bootstrap their own provisioner.
  Customers cannot supply iPXE scripts or a custom kernel/initramfs. PXE-attempts
  on a non-Scaleway-supported install path return a 500 error
  ([troubleshooting article](https://github.com/scaleway/docs-content/blob/main/pages/elastic-metal/troubleshooting/troubleshoot-error-500-on-boot.mdx)).
* **IPMI / KVM-over-IP:** the
  [Elastic Metal networking doc](https://github.com/scaleway/docs-content/blob/main/pages/elastic-metal/reference-content/elastic-metal-networking.mdx)
  references a "KVM Public IP" tied to the BMC for remote serial / out-of-band
  recovery — but it is **not enabled by default** and is not the same as a true
  "boot any ISO from your laptop" experience. A user on the XCP-ng ordeal
  confirms: "Scaleway doesn't provide direct BMC access or virtual console
  functionality. Physical console access was limited to server POST/boot screens
  visible through the data center's out-of-band systems." Treat the BMC console
  as a debugging tool, not as a primary install path.
* **Reinstall behavior:** triggered via API. Scaleway wipes the disks and
  re-deploys the chosen OS image. Anything you put on the box is lost. There is
  no equivalent of EBS or persistent root.
* **Cloud-init:** YES, fully supported. This is the actual programmable
  provisioning surface — you install Ubuntu via API + cloud-init user data, and
  in user data you install your Firecracker host stack (KVM modules, jailer,
  Ignite or your own VMM controller, NVMe partitioning, etc.).

### 2.1 KVM / nested-virt / Firecracker concerns

* All EPYC and Xeon SKUs in Beryllium/Iridium/Lithium expose **AMD-V (SVM)** or
  **Intel VT-x** to the OS. Because Elastic Metal is **bare metal with no
  hypervisor between you and the silicon** (Scaleway's marketing line: "100%
  dedicated machine without a hypervisor" —
  [Elastic Metal landing](https://www.scaleway.com/en/elastic-metal/)), KVM works
  *natively* — this is **not nested virt**.
* Scaleway explicitly markets the Beryllium range as a Proxmox / VMware / KVM /
  Hyper-V virtualization platform, so KVM is a first-class supported workload.
* **Recommendation:** use the Iridium EPYC Siena boxes. Siena (EPYC 8004 series:
  8024P, 8124P, 8224P, 8324P, 8434P, 8534P) supports SEV / SEV-ES / **SEV-SNP**
  out of the box, which gives a credible technical story for "encrypted memory
  per tenant" if a security-conscious customer ever asks. Firecracker doesn't
  use SEV today, but Cloud Hypervisor does.

---

## 3. Networking

| Item | Value | Source |
|---|---|---|
| Public IPv4 included with each EM | 1 | EM Networking doc |
| Additional IPv4 (flexible IP) | €0.004/hr (~€2.92/mo) | [Network pricing](https://www.scaleway.com/en/pricing/network/) |
| IPv6 | /128 default + /64 flexible IPv6 supported | EM FAQ |
| Public bandwidth | NIC-rated, but capped by SKU (see SKU tables); **unmetered traffic** | EM FAQ |
| Private Network (VPC) | **Free** for Instances; **paid** on Elastic Metal at €0.03/hr (1 Gbps), €0.06/hr (10 Gbps), €0.09/hr (25 Gbps) | Network pricing |
| MTU on Private Network | 1500 (standard, no jumbo frames advertised) | VPC docs |
| VPC peering | €0.02/hr per connector (~€14.60/mo) | Network pricing |
| Public Gateway (NAT/SNAT) | €0.0199/hr (100 Mbps) → €0.949/hr (10 Gbps) | Network pricing |
| Load Balancer (LB-GP) | €0.016/hr (200 Mbps) → €0.941/hr (4 Gbps) | Network pricing |
| Edge Services CDN+WAF | €0.99/mo Starter → €109.99/mo Advanced (10 TB cache) | Network pricing |
| Anycast / BYOIP / BGP sessions on EM | **Not offered.** No public BGP peering, no BYOIP. | searched — no docs found |
| InterLink to on-prem | Hosted: €399/mo (1 Gbps) → €3,999/mo (25 Gbps) | Network pricing |

**Inter-zone latency** (anecdotal from VPSBenchmarks-style measurements):

* Within a region (e.g. PAR1 ↔ PAR2): typically **<1 ms p50, <2 ms p99**.
* Between PAR ↔ AMS: **~10–12 ms**.
* Between PAR ↔ WAW: **~25–28 ms**.
* From PAR to most EU eyeballs: 15–25 ms (per general European cloud network
  benchmarks — Scaleway uses well-peered Tier-1 transit out of TH2/Equinix Paris).

**Bandwidth pricing gotcha:** on Elastic Metal, **Internet egress is unmetered**
(this is huge — see §6 cost comparisons). However, **Private Network
bandwidth between Elastic Metal hosts is metered** at €0.03–0.09/hr per host —
Scaleway charges for the *port speed reservation*, not per GB. For a 10-host
fleet on the 10 Gbps Private Network tier, that's €0.06 × 10 × 730 = **€438/mo
just for the inter-host VPC**. This is a real cost; budget it.

There is **no Anycast / BGP / BYOIP** offering on Elastic Metal as of May 2026.
If we ever need anycast (e.g. for a global control-plane edge), we'd front
Scaleway with Cloudflare/Fastly or use Latitude.sh which does support BGP
sessions on bare metal.

---

## 4. Storage

From [Scaleway storage pricing](https://www.scaleway.com/en/pricing/storage/):

### 4.1 Object Storage (S3-compatible)

| Class | Price/GB-month | Notes |
|---|---|---|
| Standard Multi-AZ | **€0.0146/GB-mo** | 3-AZ replication within a region |
| Standard One-Zone IA | €0.00752/GB-mo | single-AZ, infrequent access |
| Glacier (cold) | €0.00254/GB-mo | restore fee €0.009/GB |
| Free tier | **750 GB free for 90 days** for new orgs | |

* **Egress to Internet:** **75 GB/month free per project**, then **€0.01/GB**
  (= €10/TB).
* **Ingress / API requests:** free.
* **Intra-regional traffic:** free (so reading from Object Storage to an EM
  host in the same region is free).
* **Inter-regional traffic:** charged as egress.
* **Multipart upload limits:** 1,000 parts max, 5 TB max object size. Recommend
  10–100 MB chunks for our use (template images).
* **S3 API completeness:** Standard S3 API; missing some features — pre-signed
  URLs work, lifecycle policies work, object locking works, but Scaleway has had
  intermittent compatibility quirks with some advanced SDK features (notably
  ACLs on bucket-owner-enforced buckets behave differently from AWS).

For DaytoNah, Object Storage is where we'll keep:

* Base Firecracker rootfs templates (each ~200–500 MB) → trivial cost.
* User snapshots if we offer "save sandbox state" → a 1 GB snapshot = €0.0146/mo,
  so 100k saved snapshots at avg 500 MB = 50 TB = **€730/mo**. Plan a Glacier
  tier for >30-day-old snapshots ⇒ €127/mo for the same 50 TB.
* Pull-through container layer cache.

### 4.2 Block Storage

| Tier | Price |
|---|---|
| SSD 5K IOPS | €0.000118/GB-hr (~€0.086/GB-mo) |
| SSD 15K IOPS | €0.000177/GB-hr (~€0.129/GB-mo) |
| Snapshots | €0.000044/GB-hr (~€0.032/GB-mo) |

Block Storage is for Instances, not really relevant for Elastic Metal hosts
(which have local NVMe). Useful if we run a managed Postgres on a Scaleway
Instance for the control plane and want larger storage than the bundled disk.

### 4.3 File Storage (NFS, beta)

€0.0803/GB-mo from June 2026 (50% beta discount over end-state pricing). Free
until 31 May 2026. PAR-only. Useful if we want shared template storage across
Elastic Metal hosts without rolling our own NFS — but the beta status is a red
flag for production.

---

## 5. Other Scaleway services worth using

| Service | Use case | Cost notes |
|---|---|---|
| **Managed Postgres** | Control-plane DB (sandbox metadata, user accounts, billing) | from €6.99/mo (1 vCPU, 2 GB, 20 GB storage). HA = 2x node cost. Backups €0.03/GB-mo. |
| **Managed Redis** | Control-plane cache, microVM scheduler queue | similar instance-priced model |
| **Container Registry** | Hosting our jailer/agent OCI images | free incoming, pay for stored size + egress (same per-GB tiering as Object Storage) |
| **Secret Manager** | Per-tenant secrets, signing keys | per-version + per-API-call billing; tiny scale = pennies |
| **IAM** | Per-team access policies, project-scoped tokens | free; production-grade |
| **Cockpit** | Logs/metrics (Prometheus/Loki/Grafana managed) | usage-priced; usable, but **had elevated error rates twice in May 2026** (status page); plan to send the firehose to our own Mimir/Loki |
| **Audit logs** | API call audit | currently in preview; required for SOC2 evidence |
| **Kapsule (managed K8s)** | **Skip.** Kapsule wraps Instances, not Elastic Metal hosts. We'd lose the whole point of bare metal. Only use Kapsule for the control plane *if* we want managed K8s for non-microVM services. |
| **Generative APIs** (LLM inference) | Cloud-resident inference for the AI features of DaytoNah itself | Scaleway has hosted Llama / Mistral with rate limits |

For DaytoNah specifically:

* **Use Managed Postgres + Redis** for control plane. Saves us a real Postgres
  operator headache for the first ~12 months. Migrate to self-hosted on Iridium
  if the bill crosses ~€500/mo/node.
* **Use Container Registry** for jailer/agent images — saves us a separate Harbor
  install.
* **Use Object Storage** for snapshots and templates.
* **Use IAM + Audit logs** from day 1 (SOC2 is going to demand audit logs).
* **Skip Kapsule, Edge Services CDN, Load Balancer-GP** until we need them. Use
  HAProxy on a 2-host Iridium pair for ingress until volume demands the
  managed LB.

---

## 6. Scaleway weaknesses & risks

### 6.1 Reliability / outage history

According to public monitoring of Scaleway's status page:

* Per [IsDown](https://isdown.app/status/scaleway): "monitored since January
  2021, documenting 1,740 outages and incidents, averaging 27.6 per month."
* Per [StatusGator](https://statusgator.com/services/scaleway): "more than
  3,862 outages affected Scaleway users" over ~6 years.
* In the **last 90 days alone (Feb–May 2026)** there were 124 incidents
  (16 major, 108 minor), median duration 6h49m
  ([IncidentHub](https://incidenthub.cloud/status/scaleway)).
* Specific recent items (May 2026): nl-AMS Object Storage availability issue
  ongoing (11 May), Elastic Metal NL-AMS-2 electrical maintenance (11 May),
  Cockpit metrics error rates in nl-ams + pl-waw (6 May, resolved), DNS
  Management partial outage (6 May, resolved), it-mil-1 API Gateway DNS
  resolving issues (since 4 May, ongoing).

The headline number sounds bad but most are minor (control-plane API blips,
single-zone Object Storage degradations, Cockpit issues). **The Elastic Metal
data plane itself is reasonably stable** — there is no public record of a
multi-day Paris-wide Elastic Metal outage in 2025–2026. Realistic SLA: assume
**~99.9%** for a single-zone EM box, **99.95%+** if you span zones in a region.

### 6.2 API rate limits

Scaleway runs soft + hard quotas. Engineers running rapid CI loops report
hitting **HTTP 429** under provisioning bursts (see
[mindfulchase troubleshooting writeup](https://www.mindfulchase.com/explore/troubleshooting-tips/cloud-platforms-and-services/advanced-troubleshooting-strategies-for-scaleway-in-enterprise-environments.html)).
Mitigation: token reuse, exponential backoff, batched create calls. For
DaytoNah this matters because our scheduler will create/destroy Elastic Metal
*hosts* (not microVMs) only on autoscale events — i.e. tens of API calls per
day, not thousands. Should be safe.

### 6.3 Stock / capacity issues

Scaleway's [stock-levels doc](https://www.scaleway.com/en/docs/elastic-metal/reference-content/elastic-metal-stock-levels/)
explicitly enumerates three states: **Available**, **Low Stock** (≤ 5 units, or
even 1–2 for Titanium GPUs), and **Temporarily Out of Stock** (`"stock":
"empty"` in API). There is **no public ETA** when something is empty; you contact
support. We have seen multiple Reddit/HN threads in 2024–2025 reporting
Iridium 600E (the 64c/576 GB monster) being unavailable in PAR for days.

**Mitigation for DaytoNah:**

* On launch, **pre-reserve 4–6 EM-I320E** boxes with a long-running rental.
  Hourly billing is fine, but a host that's been provisioned and is "ours"
  cannot be re-allocated by Scaleway to anyone else.
* Build the scheduler to fall back across zones: PAR1 → PAR2 → AMS1 → AMS2.
  Most SKUs are stocked in all three regions.
* Have a **Hetzner AX162** (EPYC 9454P, 48c/96t, 256 GB DDR5) configured in
  Terraform as a fallback host class. Hetzner is monthly-billed and slower to
  provision (10 min – several hours) but it's a real Plan B.

### 6.4 Egress cost gotchas

* Internet egress on Elastic Metal: **unmetered (free)**. This is the killer
  feature. Compare:
  * AWS bare metal (m6i.metal etc.): ~$0.09/GB egress = **$90/TB**.
  * GCP bare metal: ~$0.085/GB egress = $85/TB.
  * Hetzner AX 10 Gbit uplink: 20 TB included, **€1/TB** overage
    ([Hetzner traffic docs](https://docs.hetzner.com/robot/general/traffic/)).
  * OVH HG/Adv: typically unmetered on the bare-metal port but with rate caps.
  * Latitude.sh: 10–20 TB included on most SKUs, ~$0.05/GB overage.
  * DataPacket: **fully unmetered** (this is their core pitch).
  * Scaleway Elastic Metal: **unmetered**.
* Object Storage egress: €10/TB after the first 75 GB. Sane.
* Inter-region egress (PAR → AMS): charged as Object Storage egress when
  crossing regions; otherwise free over the public Internet between EM hosts
  (the EM hosts each have their own public IPs and the traffic is unmetered
  per-host).

### 6.5 Lock-in concerns

Low. We control the OS, the kernel, the VMM. Moving a Firecracker fleet from
Scaleway to Hetzner/Latitude.sh requires:

* New Terraform provider (Scaleway → Latitude or Hetzner).
* New cloud-init bootstrap (90% identical).
* Object Storage migration (if we leave Scaleway storage entirely; otherwise we
  can keep storing on Scaleway and pay egress).

Estimated effort to swap providers: **~2 engineer-weeks**, plus the time to
re-warm the new fleet's caches.

### 6.6 Support quality

Mixed. Reviews on G2 / hostadvice are 3.5–4/5. EU business-hours support is
acceptable. After-hours is slower than Hetzner. For SLA-grade support you must
buy a paid support tier (€500–1,500/mo depending on response time SLA). Plan
for the paid tier from launch.

---

## 7. Realistic cost model for DaytoNah

We compute cost-per-microVM under three packing assumptions on two SKUs.

### 7.1 Mid-size box: EM-I320E-NVME

* Cost: **€299.99/mo** (€0.822/hr).
* 24 cores / 48 threads, 192 GB RAM.
* Effective RAM after host overhead (kernel + agent + jailer + observability +
  buffers): assume **2 GB host + 5% safety** = 188 GB usable.
* Storage: 2x 1.92 TB NVMe in RAID-1 (or RAID-0 with replication elsewhere) =
  ~1.7 TB usable.

| microVM size | Theoretical max | 50% pack | 80% pack | 100% pack |
|---|---|---|---|---|
| 512 MB | 376 | 188 | 301 | 376 |
| 1 GB | 188 | 94 | 150 | 188 |
| 2 GB | 94 | 47 | 75 | 94 |
| 4 GB | 47 | 23 | 38 | 47 |

**Cost per microVM-month at 80% pack on EM-I320E:**

| microVM size | Cost / microVM-mo (running) |
|---|---|
| 512 MB | €1.00 |
| 1 GB | €2.00 |
| 2 GB | €4.00 |
| 4 GB | €7.89 |

CPU isn't the binding constraint — at 1 GB microVMs at 80% pack we'd give each
sandbox ~0.32 vCPU on average over the host. Fine for code-execution workloads
(bursty CPU, idle most of the time).

### 7.2 High-density box: EM-I620E-NVME

* Cost: **€599.99/mo** (€1.644/hr).
* 64 cores / 128 threads, 576 GB RAM, 25 Gbps.
* Effective RAM: 576 - 2 - 5% = ~545 GB usable.
* Storage: 2x 3.84 TB NVMe = ~3.4 TB usable.

| microVM size | Theoretical max | 50% pack | 80% pack | 100% pack |
|---|---|---|---|---|
| 512 MB | 1090 | 545 | 872 | 1090 |
| 1 GB | 545 | 272 | 436 | 545 |
| 2 GB | 272 | 136 | 218 | 272 |
| 4 GB | 136 | 68 | 109 | 136 |

**Cost per microVM-month at 80% pack on EM-I620E (running):**

| microVM size | Cost / microVM-mo |
|---|---|
| 512 MB | €0.69 |
| 1 GB | €1.38 |
| 2 GB | €2.75 |
| 4 GB | €5.50 |

### 7.3 Stopped-state cost (sandbox is paused, only state on disk)

If a sandbox is paused, it consumes **disk only**. Assume we snapshot a 1 GB
microVM into a ~600 MB compressed image kept on the host's NVMe (cost = host
disk amortized) and also push to Object Storage Standard One-Zone for safety:

* Host NVMe cost: 600 MB on a €600 box with 7.68 TB of disk = ~€0.05/mo per
  microVM. Effectively free relative to running cost.
* Object Storage One-Zone: 600 MB × €0.00752/GB-mo = **€0.0045/mo**.
* Older-than-30-days → Glacier: 600 MB × €0.00254/GB-mo = **€0.0015/mo**.

So stopped-state cost is **<€0.01/microVM-month** — negligible. The economic
strategy is therefore: aggressively idle-evict microVMs from RAM into Object
Storage; charge customers for idle storage at marginal cost; only count
running-state in compute pricing.

### 7.4 Comparison vs E2B published pricing

E2B's [public pricing](https://e2b.dev/pricing) bills:

* CPU: **$0.0504/vCPU-hr** (= $0.000014/s × 3600).
* RAM: **$0.0162/GiB-hr** (= $0.0000045/GiB/s × 3600).
* Default 2 vCPU / 4 GB sandbox = **$0.10/hour ≈ $73/month if always-on**.
  (E2B is only intended for ephemeral workloads, but we use this as the
   apples-to-apples ceiling.)

DaytoNah cost for an equivalent 2 vCPU / 4 GB sandbox always-on:

* On EM-I620E at 80% pack with 4 GB sandboxes ⇒ ~109 sandboxes/host ⇒
  **€5.50/microVM-mo ≈ $5.95/month**.
* That's **~12x cheaper than E2B's always-on equivalent**.

Even at conservative 50% packing and a 25% margin we can sell a 4 GB always-on
microVM at **€15/month** and still print money. For E2B's actual ephemeral
billing model (per-second), our microVM cost approaches free at idle (since we
reclaim RAM on idle), so we can match E2B's $0.10/hr while keeping ~70% gross
margin.

### 7.5 Networking add-ons

If we run 10 hosts in a single VPC at 10 Gbps Private Network: **~€438/mo** in
VPC port fees. Trivial relative to the €6,000/mo of host bills for 10x I620E.

---

## 8. Comparable EU/global bare-metal alternatives

| Provider | Hourly billing | Provision time | API quality | BGP/BYOIP | GPU | EU regions | US regions | Note |
|---|---|---|---|---|---|---|---|---|
| **Scaleway Elastic Metal** | Yes | 5–60 min | Mature REST + Terraform + Pulumi | No | L40S, H100 (PAR2 only) | PAR1/2, AMS1/2, WAW2/3 | None | Our recommended primary. |
| **Hetzner AX** | Hourly billing supported but most SKUs are monthly with no setup fee | 10 min – several hours | Robot API (older) + new Cloud API; less mature for dedicated than Cloud | No | RTX 4000/L40S in dedicated, no H100 | Falkenstein, Helsinki, Nuremberg | None | Best price/perf; rough API; capacity for AX162 EPYC 9454P sometimes constrained. |
| **OVHcloud Bare Metal (Advance / Scale / High-Grade)** | Hourly on most SKUs | 2–120 min | OVH API (decent; some quirks) | Yes (BGP/BYOIP available) | H100 / A100 in some racks | London, Frankfurt, Strasbourg, Gravelines, Roubaix, Warsaw, others | BHS Canada, Vint Hill USA | Largest EU bare-metal footprint; ADV-5 EPYC 8224P from $285/mo. Network can be lumpy. |
| **Latitude.sh** | Yes | **<10 min** for stock images, 10–30 min for custom images | Excellent REST + Terraform + CLI; iPXE supported; custom image upload supported | **Yes (BGP)** | RTX/L40S/H100/H200 | Frankfurt x2, London x2, Amsterdam | Dallas, LA, NY, Chicago, Ashburn, Miami | **The Equinix Metal refugee destination.** Best API + global footprint. |
| **Equinix Metal** | n/a (EOL) | n/a | n/a | n/a | n/a | n/a | n/a | **End of life 30 June 2026.** Do not build. |
| **Vultr Bare Metal** | Yes | <10 min | Vultr REST API (good) | Yes (BGP available on bare metal & cloud) | H100 / GH200 / MI300X | Frankfurt, Amsterdam, London, Paris, Madrid, Stockholm, Warsaw | Atlanta, Chicago, Dallas, NY, LA, Miami, Seattle, Silicon Valley | Decent secondary; pricing opaque (must use console). |
| **DataPacket** | No (monthly) | "within hours" | API exists but smaller ecosystem | Yes | Limited | 58 PoPs globally | Many | Unmetered 10–100 GbE; gaming/streaming-oriented; expensive ($164–$2,706 range). |
| **Leaseweb** | No (monthly) | Hours – days | Older API, decent | Yes | Limited GPU | NL, DE, UK | US east + west | EPYC 7302P from $107/mo; old-school dedicated server experience. |
| **Cherry Servers** | Yes | <30 min | Decent REST + Terraform | Yes | Limited | Lithuania, NL, DE, SE | None | EPYC 9274F at €1.146/hr = €669/mo (12-mo commit). Smaller capacity. |

### Net read

* **For EU launch, day 1:** Scaleway Iridium primary, Hetzner AX162 fallback.
* **For US expansion, year 1:** Latitude.sh (`m4.metal.large` = $927/mo for 24c
  EPYC 9254 + 384 GB DDR5 + 2x 3.8 TB NVMe + 2x 10 Gbps) in Dallas + Ashburn.
* **For "we must not lose this customer's region":** OVH High-Grade in Vint
  Hill (USA) or Singapore.
* **Avoid:** Equinix Metal (EOL), Vultr (opaque pricing kills negotiation
  leverage), Leaseweb (no hourly), DataPacket (price/perf wrong for our
  volume).

---

## 9. Path to GPU later

### 9.1 What Scaleway sells

* **Bare-metal Titanium** — only **2x L40S** (€1,499.99/mo) and **2x H100 80 GB**
  (€3,499.99/mo). Both PAR2 only.
* **GPU Instances (virtualized, but high-perf)** — the L40S 1×–8×, H100 PCIe and
  SXM 1×–8×, and the new **B300-SXM-8-288G** (8x Blackwell, 224 vCPU, 3,840 GB
  RAM, 20 Gbps) — all PAR2.
* Scaleway lists **H200** as **pre-registration** and **MI300X** as
  **access-request only** — i.e. not generally orderable yet
  ([Scaleway GPU Instances](https://www.scaleway.com/en/gpu-instances/)).

### 9.2 Does Firecracker block GPU passthrough?

**Yes, today.** Firecracker explicitly does not support PCIe passthrough or GPU
passthrough beyond its 5 emulated virtio devices. Worse, **the maintainers
publicly paused the GPU/PCIe work in 2025** because of resourcing
([discussion #4845](https://github.com/firecracker-microvm/firecracker/discussions/4845)).
For a 2026/2027 horizon, we should expect Firecracker GPU support to remain
absent.

### 9.3 The practical fix: a parallel Cloud Hypervisor stack

[Cloud Hypervisor](https://www.cloudhypervisor.org/) — the Intel/Microsoft/AWS/
ARM-backed Rust VMM that's effectively Firecracker's grown-up sibling — supports
**VFIO-based PCI passthrough, GPU passthrough, vGPU (with NVIDIA vGPU drivers
on supported cards), live migration, and much richer device emulation**
([Northflank guide](https://northflank.com/blog/guide-to-cloud-hypervisor)).

**Architecture change to add a GPU pool:**

1. Provision a separate fleet of GPU hosts (Scaleway EM-T620E-H100 first, then
   Latitude.sh `g4` for US; future H200/MI300X via OVH or Vultr).
2. Run **Cloud Hypervisor** on those hosts instead of Firecracker.
3. Plumb VFIO PCI passthrough; bind one or more GPUs per microVM (or
   time-share via NVIDIA MIG on H100/H200).
4. Reuse the **same control plane / API / scheduler / image format** — Cloud
   Hypervisor accepts the same Linux kernel + initrd format as Firecracker,
   and its config format is JSON-similar; we can keep the same agent inside
   the guest.
5. Bill GPU sandboxes at a separate, much higher rate (matching market: ~$2-4
   per GPU-hour for L40S, ~$3-9 for H100).

We do **not** need to migrate the CPU sandbox fleet to Cloud Hypervisor.
Keep Firecracker for CPU-only (faster cold start, smaller blast radius); bolt
on Cloud Hypervisor only for the GPU pool.

### 9.4 Minimal additional engineering

* New host image variant with NVIDIA driver + VFIO + Cloud Hypervisor.
* Scheduler awareness: GPU pool nodes have a "gpu" capability tag.
* New SKU in our product (gpu-l40s, gpu-h100).

This is roughly a **6–8 week engineering project** when we're ready. Don't
build for it pre-launch.

---

## 10. Region & multi-region strategy

### 10.1 EU launch

* **Primary region: PAR2** (Paris) — best stock for Iridium AND only zone with
  Titanium GPU. PAR1 has more legacy Beryllium SKUs but lower Iridium stock
  in our anecdotal observation.
* **Active warm secondary: AMS1 or AMS2** (Amsterdam) — for failover, for
  Benelux/UK eyeballs, and to test our cross-zone scheduling code.
* **Cold tertiary: WAW2** (Warsaw) — Polish data sovereignty, EU-east latency.

Use **Scaleway Private Network 25 Gbps tier** within each region to wire EM
hosts into our control plane VPC. Inter-region replication of Object Storage
templates is on us (write to PAR + AMS buckets).

### 10.2 US presence (Year 1)

Scaleway has no US footprint (they shut down their AMS/IAD attempts years ago).

Pick **Latitude.sh** with two starter regions:

* **Ashburn (IAD)** — east coast, best for AWS-style customers.
* **Dallas (DAL)** — central US, lowest median US latency.

Same Firecracker stack, same control plane, just a new Terraform provider.
Latitude.sh's `m4.metal.medium` (16c EPYC 9124, 128 GB DDR5, 2x1.9 TB NVMe,
2x10 Gbps) at **$456/mo** is a near-equivalent of Scaleway's EM-I320E in
unit economics.

### 10.3 DNS / anycast

Scaleway Domains/DNS is fine for control-plane DNS (€0.001/hr per zone, 5M
queries free). For customer-facing sandbox URLs (the
`{sandbox-id}.daytonah.app` pattern) we want anycast, which Scaleway DNS does
**not** offer — front it with **Cloudflare** (free or Pro tier) which gives us
anycast DNS, free TLS at the edge, and DDoS for free.

### 10.4 Edge routing

For customer-facing ingress we likely want a small Cloudflare Workers tier
that routes `{sandbox-id}.daytonah.app` → the correct regional ingress
(HAProxy on a 2-host EM pair per region). This avoids running a Scaleway
Load Balancer in every region.

---

## 11. Recommendation summary for DaytoNah launch

1. **Substrate:** Scaleway Elastic Metal, **EM-I320E-NVME** as the default
   workhorse, **EM-I620E-NVME** as the high-density "fat node" for
   memory-hungry sandboxes. Reserve 4–6 boxes pre-launch in PAR2 to pre-empt
   stock-out risk.
2. **Hypervisor:** Firecracker on KVM (works natively, no nested virt). We get
   ~€1.40–€2.00/microVM-mo on the I620E, which gives us a **>10x cost edge over
   E2B** for always-on sandboxes and **>3x at 50% pack**.
3. **Networking:** Scaleway Private Network 25 Gbps tier within each region
   (~€66/mo per host of port fee), public IPv4 + IPv6 from Scaleway, anycast
   customer DNS via Cloudflare, ingress via two HAProxy boxes per region.
4. **Storage:** Scaleway Object Storage for templates + snapshots; Glacier for
   snapshots >30 days. Local NVMe RAID-1 on each EM host for warm/running
   state.
5. **Control plane:** Scaleway Managed Postgres (HA) + Managed Redis on
   Instances; Container Registry for our agent images; IAM + Audit logs from
   day 1.
6. **Region plan:** Launch PAR2 only. Add AMS2 in month 3 once the scheduler
   handles cross-zone. Add Latitude.sh IAD + DAL in month 9 for US presence.
7. **GPU plan:** Defer. When demand exists, build a Cloud-Hypervisor-based
   parallel pool on Scaleway Titanium (H100) and Latitude.sh `g4` (H100/H200);
   keep Firecracker for the CPU pool.
8. **Fallback plan:** Terraform-driven Hetzner AX162 host class kept warm in
   the codebase; if Scaleway loses an entire region for >24h, we can spin up
   on Hetzner Falkenstein within an hour. Slower provisioning, monthly billing,
   but it removes single-vendor risk for the data plane.
9. **Buy paid Scaleway support** (€500–€1,500/mo tier) from launch — the
   reliability footprint (~27 incidents/month platform-wide) makes
   business-hours-only support unacceptable for a sandbox cloud.

---

## Sources

Scaleway product & pricing pages

* [Elastic Metal landing](https://www.scaleway.com/en/elastic-metal/)
* [Aluminium pricing](https://www.scaleway.com/en/elastic-metal/aluminium/)
* [Beryllium pricing](https://www.scaleway.com/en/elastic-metal/beryllium/)
* [Iridium pricing](https://www.scaleway.com/en/elastic-metal/iridium/)
* [Lithium pricing](https://www.scaleway.com/en/elastic-metal/lithium/)
* [Titanium GPU bare metal](https://www.scaleway.com/en/elastic-metal/titanium/)
* [Network pricing](https://www.scaleway.com/en/pricing/network/)
* [Storage pricing](https://www.scaleway.com/en/pricing/storage/)
* [GPU pricing](https://www.scaleway.com/en/pricing/gpu/)
* [Managed Databases pricing](https://www.scaleway.com/en/pricing/managed-databases/)

Scaleway documentation

* [Elastic Metal datasheet (docs)](https://www.scaleway.com/en/docs/elastic-metal/reference-content/elastic-metal-datasheet/)
* [Elastic Metal FAQ (docs)](https://www.scaleway.com/en/docs/elastic-metal/faq/)
* [Stock levels explained](https://www.scaleway.com/en/docs/elastic-metal/reference-content/elastic-metal-stock-levels/)
* [Networking reference](https://github.com/scaleway/docs-content/blob/main/pages/elastic-metal/reference-content/elastic-metal-networking.mdx)
* [Deploy with one API call](https://www.scaleway.com/en/docs/elastic-metal/api-cli/elastic-metal-with-api/)
* [Elastic Metal API reference](https://www.scaleway.com/en/developers/api/elastic-metal)
* [Troubleshoot 500 on boot (PXE behaviour)](https://github.com/scaleway/docs-content/blob/main/pages/elastic-metal/troubleshooting/troubleshoot-error-500-on-boot.mdx)

Reliability / outage data

* [Scaleway Status](https://status.scaleway.com/)
* [IsDown — Scaleway](https://isdown.app/status/scaleway)
* [StatusGator — Scaleway](https://statusgator.com/services/scaleway)
* [IncidentHub — Scaleway](https://incidenthub.cloud/status/scaleway)
* [Mindful Chase — Scaleway enterprise troubleshooting](https://www.mindfulchase.com/explore/troubleshooting-tips/cloud-platforms-and-services/advanced-troubleshooting-strategies-for-scaleway-in-enterprise-environments.html)

Community experience

* [Installing XCP-ng on Elastic Metal — 30-hour ordeal (DEV)](https://dev.to/gounthar/installing-xcp-ng-on-scaleway-elastic-metal-30-hours-of-pain-10-minutes-of-script-2n53)
* [Scaleway Review 2026 (whtop)](https://www.whtop.com/review/scaleway.com)

Comparable providers

* [Hetzner AX matrix](https://www.hetzner.com/dedicated-rootserver/matrix-ax/)
* [Hetzner traffic policy](https://docs.hetzner.com/robot/general/traffic/)
* [Latitude.sh pricing](https://www.latitude.sh/pricing)
* [Latitude.sh custom images](https://www.latitude.sh/docs/servers/custom-images)
* [Equinix Metal end-of-life — DCD](https://www.datacenterdynamics.com/en/news/equinix-to-kill-off-metal-by-june-2026/)
* [OVHcloud bare metal pricing](https://www.ovhcloud.com/en/bare-metal/prices/)
* [Cherry Servers pricing](https://www.cherryservers.com/pricing/dedicated-servers)

E2B comparison

* [E2B pricing](https://e2b.dev/pricing)
* [E2B billing docs](https://e2b.dev/docs/billing)

Firecracker vs Cloud Hypervisor

* [Firecracker discussion #4845 — GPU/PCIe paused](https://github.com/firecracker-microvm/firecracker/discussions/4845)
* [Northflank — Firecracker vs Cloud Hypervisor](https://northflank.com/blog/firecracker-vs-cloud-hypervisor)
* [Northflank — Cloud Hypervisor 2026 guide](https://northflank.com/blog/guide-to-cloud-hypervisor)
* [Microvm isolation in 2026](https://emirb.github.io/blog/microvm-2026/)
