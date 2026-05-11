# 06c — Object Storage Backends for DaytoNah

*Status: draft, May 2026. Author: research pass. Scope: pick the bucket(s) that hold snapshots, CAS chunks, archived sandboxes, and backups. Pricing, latency, egress, blast radius. Tiering policy / GC / lifecycle covered separately in 06b.*

## 0. TL;DR

Use **Scaleway Object Storage One-Zone-IA** (or Standard for the hottest 24 h) in PAR2 as v1 hot tier, **Scaleway Glacier** for cold after 30 d via lifecycle, and a **Backblaze B2** off-Scaleway mirror of irreplaceable data. Don't use R2 in v1 — zero-egress is attractive but cross-provider latency kills snapshot resume p50 and the Scaleway-side egress isn't free. Defer Garage / SeaweedFS to v2; savings are real at PB scale but ops cost dominates below 100 TB.

## 1. Workload model

- **Snapshot blobs** (memory + dirty disk). 50 MB – 4 GB. Write-once read-few. Hot ~24 h, long tail to months.
- **CAS image/template chunks.** 4 MB content-addressed. Write-once read-many. Popular base templates (python:3.13, node:24, ubuntu:26.04) re-pulled hundreds/day fleet-wide. Read-IOPS dominant.
- **Archived sandboxes.** GB-scale single blob. Write-rarely read-rarely. Cold-tier.
- **Backups.** Postgres logical + physical, Loki/audit archives, Firecracker config snapshots. Daily writes, near-zero restore. 1–7 y retention.

Sizing per 1k / 100k / 1M concurrent sandboxes (incl. churn):

| Class | Per-sb avg | 1k | 100k | 1M |
|---|---|---|---|---|
| Snapshots (7 d retention) | 800 MB | 0.8 TB | 80 TB | 800 TB |
| CAS (dedup'd, fleet-shared) | — | 0.5 TB | 5 TB | 25 TB |
| Archive (30 d) | 1.5 GB | 1.5 TB | 150 TB | 1.5 PB |
| Backups (90 d) | — | 0.3 TB | 5 TB | 40 TB |
| **Total stored** | | **~3 TB** | **~240 TB** | **~2.4 PB** |

Sustained ops/s (10× burst on storms):

| Sandboxes | GET/s | PUT/s |
|---|---|---|
| 1k | 50 | 20 |
| 100k | 5,000 | 2,000 |
| 1M | 50,000 | 20,000 |

## 2. Option A — Scaleway Object Storage

The native option. PAR2 buckets co-located with our PAR2 metal — intra-region locality free.

**2026 pricing** (Scaleway storage pricing page, May 2026; EUR, ~1.08 USD/EUR):

| Class | Storage €/GB/mo | Retrieval | Internet egress |
|---|---|---|---|
| Multi-AZ Standard | 0.0146 | n/a | 75 GB free, then €0.01/GB |
| One-Zone-IA | 0.012 | n/a | same |
| Glacier (C14) | 0.002 | €0.009/GB restore | same |

100 TB: Standard ~€1,460/mo, One-Zone-IA ~€1,200/mo, Glacier ~€200/mo (+ restore).

**Intra-region egress is free.** Killer feature: PAR2 metal reading PAR2 Object pays $0 in transfer.

**Latency.** Sub-ms RTT on Scaleway private net; Object front-end p50 first-byte ~15–30 ms warm, 50–80 ms cold. Per-bucket aggregate throughput scales to ~100 Gbit/s; per-connection well below that, so multi-connection downloads saturate host NIC.

**Multipart.** 5 TB max object, 1000 parts max → min 5 MB per part to hit cap. Our 4 GB snapshots fit in 16 MB × ≤256 parts; 4 MB CAS chunks are single-PUT.

**Per-prefix QPS.** No published hard cap. Front-end auto-shards on hash prefix; partition keys (`snap/ab/cd/...`).

**Concerns + fixes.**
- *€0.01/GB internet egress dominates at scale.* Fix: front user downloads with our own Cloudflare zone (cache hit → $0).
- *Glacier restore €0.009/GB.* Fix: only freeze what we don't expect to thaw.
- *Single-region blast radius.* Fix: CRR to AMS2 for irreplaceable subset; B2 off-Scaleway mirror (§13).

## 3. Option B — Cloudflare R2

Zero-egress pitch. S3-compatible (caveats in §14).

**2026 pricing** (Cloudflare R2 docs, May 2026):

| Tier | $/GB/mo | Class A /M | Class B /M | Egress |
|---|---|---|---|---|
| Standard | 0.015 | 4.50 | 0.36 | $0 |
| Infrequent Access | 0.010 | 9.00 | 0.90 | $0.01/GB retrieval, 30 d min |

**Latency PAR2→R2.** TLS terminates at CF Paris (~2–5 ms) but uncached R2 reads pull from the EU primary (Amsterdam/Frankfurt) — 15–40 ms first-byte. Snapshot blobs are large and seldom-repeat-read; CF edge cache won't save them.

**Ops-cost gotcha.** At 100k sandboxes, 5,000 GET/s = ~13B GETs/mo = **$4,680/mo Class B** alone. 2,000 PUT/s = ~5.2B PUTs/mo = **$23,400/mo Class A**. CAS chunk pulls are exactly the wrong shape for R2 pricing. Fix: pack chunks into 256 MB packs and Range GET — CF counts one Range GET as one Class B op, collapsing the count ~64×.

**Regional locality.** Snapshots resume on the same Scaleway PAR2 host they checkpointed on. With Scaleway Object that's free intra-region; with R2 every read crosses the Scaleway↔CF boundary, **incurring Scaleway-side egress** at €0.01/GB. R2's "free egress" is one-sided — Scaleway doesn't reciprocate.

**Concerns + fixes.**
- *Class A/B scale with request count.* Fix: pack chunks; batch dump writes; no hot-path list-bucket calls.
- *Scaleway egress on every R2 read kills the savings.* Fix: don't put hot snapshot/CAS on R2 in v1; reserve R2 for public-egress-heavy workloads where Scaleway-side cost is the bigger line item.

## 4. Option C — Backblaze B2

Cheap-storage workhorse. S3-compatible; AMS (EU Central) matters for us.

**2026 pricing.** $6/TB/mo storage ($0.006/GB) — under half Scaleway One-Zone-IA, ~40% of R2 Standard. Class B ops $0.004/10k, Class A mostly free. Egress: free up to 3× monthly storage, $0.01/GB beyond. **Cloudflare Bandwidth Alliance** = unmetered when CF is the receiver (not transit).

**B2 Cold archive tier** (rolled out 2025): ~$1/TB/mo, $10/TB restore. Right for 90 d+ Postgres dumps and audit archives. Not for snapshots — restore latency too high.

**Latency PAR2 → B2 AMS.** ~10–15 ms RTT public peering, no private interconnect with Scaleway. First-byte 80–150 ms; per-connection 50–100 MB/s. 2 GB snapshot ≈ 20–40 s single-conn.

**Concerns + fixes.**
- Latency rules B2 out for hot-path resume. Fix: B2 only for cold archive + DR mirror.
- Bandwidth Alliance free only with CF as receiver. Fix: never assume B2→user free; route through CF.
- 3× egress cap bites on full restore. Fix: budget $10/TB worst case in DR plan.

## 5. Option D — Self-hosted MinIO

MinIO Inc. archived `minio/minio` on 2026-04-25 after a Dec 2025 README declaring "maintenance mode." (Sibling research said 2026-02-14 — that was probably the docs/console split; the public archive event is April. Either way: **upstream is dead**.)

License is AGPLv3 (irrevocable, existing release usable). Community fork at pigsty/minio with debs/rpms via silo.pigsty.io — two visible maintainers, no published security disclosure SLA.

**Why this is a no.**
- No commercial vendor for CVE response on S3 API / IAM / EC paths — unacceptable for a service holding customer snapshots.
- AGPL contagion review is lawyer-tax we don't want at v1.
- No roadmap; today's MinIO is great, tomorrow's diverges and nobody owns it.
- Running ≥6-node EC cluster is real ops load vs. an `s3:` URL.

Only makes sense at PB scale where storage cost saving exceeds 1 FTE-yr (~$300k) — roughly 3–5 PB on Scaleway. We are not there. **No for v1, no for v2.** If we self-host later, evaluate Garage and SeaweedFS instead.

## 6. Option E — Self-hosted Garage

**License: AGPLv3, not Apache 2.0.** Sibling research file 06b had this wrong — verified against upstream Cargo.toml and README at `git.deuxfleurs.fr/Deuxfleurs/garage`. Confusion likely from RustFS / SeaweedFS being Apache 2.0. Operating a stock binary doesn't trigger AGPL distribution obligations; modifying does.

**Architecture.** Single Rust binary, no external metadata store (vs SeaweedFS's required filer DB). Geo-aware by design. CRDT metadata, strong consistency on objects, 1–2 GB RAM per node.

**Topology for DaytoNah.** 3× Scaleway EM-B112X-SSD per region (each 4× 3.84 TB NVMe). Garage uses replication, not erasure coding — RF=3 → 33% efficiency vs 70%+ for EC stores. **Major downside at scale.**

**vs managed Scaleway at 100 TB usable.** Scaleway One-Zone-IA €1,200/mo. Garage on 3× EM-B112X-SSD (~€450/mo each, 15 TB usable each at RF=3) ≈ €1,350/mo + ops. **Break-even at best, worse below.** Per-node throughput tops out ~1k req/s in published benchmarks. Realistic ops cost: 0.25–0.5 FTE.

Verdict: **defer to v2.** AGPL is a yellow flag; cost only wins above ~500 TB. Re-evaluate at 250 TB stored.

## 7. Option F — SeaweedFS

Apache 2.0, Go, distributed. Volume servers + filer (Postgres/Redis/Cassandra/leveldb) + S3 gateway. Packs small objects into large append-only volume files → O(1) seek per get. Active community (weekly commits May 2026); EC 10+4 supported; tiered cold S3 backend.

**vs Garage.**
- License: Apache 2.0 wins over AGPL.
- Efficiency: EC 10+4 = 71% vs Garage RF=3 = 33%. **Decisive at PB scale.**
- Ops: needs external filer DB; Garage is single-binary. Garage wins for small teams.
- Performance: SeaweedFS dominates small-object workloads.
- Geo: Garage native; SeaweedFS via "remote stores" (bolted on).

**Fit.** CAS chunks (4 MB read-many) is the SeaweedFS sweet spot. Snapshots and backups handled fine.

**Concerns + fixes.** Filer DB SPOF → HA Postgres. S3 gateway single process → run N, front with HAProxy. Operational surface → not for v1.

Verdict: **right candidate for v2 self-hosted** if/when we self-host. Stronger long-term case than Garage.

## 8. Option G — Tigris

Fly.io-incubated, S3-compatible, multi-region by default. Drop-in for `aws-sdk-go-v2`/`boto3`.

**2026 pricing:** Standard $0.02/GB/mo, multi-region $0.025/GB/mo, replica region +$0.02/GB. Class A $0.005/1k, Class B $0.0005/1k (10× cheaper than R2). Egress $0 anywhere.

100 TB multi-region = $2,560/mo + ops; ~2× Scaleway One-Zone-IA with CRR baked in.

**Latency PAR2 → Tigris EU (AMS primary).** ~10–15 ms RTT, 30–60 ms first-byte. ~2× worse than Scaleway intra-region, ~2× better than B2.

**Wins:** baked-in multi-region replication, zero egress, cleaner Class A/B than R2.
**Loses:** 2× storage cost vs Scaleway, cross-provider latency on every resume, Scaleway-side egress on writes.

Verdict: **interesting for v2 multi-region**, not v1 hot path.

## 9. Option H — Hybrid Scaleway hot + B2 cold

Hot reads on Scaleway One-Zone-IA in PAR2 (free intra-region egress); after 30 d untouched lifecycle to Scaleway Glacier (cheap, same vendor, €0.009/GB restore) or B2 cold (cheaper, off-Scaleway DR baked in, slower restore).

**Savings at 100 TB, 70% cold:**

| Variant | 30 TB hot | 70 TB cold | Total/mo |
|---|---|---|---|
| All One-Zone-IA | €360 | €840 | €1,200 |
| One-Zone-IA hot + Scaleway Glacier cold | €360 | €140 | €500 |
| One-Zone-IA hot + B2 cold | €360 | ~€390 | €750 |

Pure-Scaleway hybrid wins on cost. B2 hybrid wins on **DR posture** (the off-vendor copy is the point, not the storage saving).

**Ops.** Scaleway lifecycle = one JSON. Cross-vendor sync needs rclone-cron + we pay Scaleway egress to migrate (~€700 one-time for 70 TB; ~€50/mo at 5 TB churn).

Verdict: **adopt Scaleway-native hybrid in v1.** Add B2 mirror only for DR (irreplaceable subset, §13).

## 10. Egress cost modeling — the make-or-break section

Top 3 candidates: **Scaleway One-Zone-IA**, **Cloudflare R2**, **Backblaze B2**. All math at May-2026 rates, EUR converted to USD at 1.08, rounded to nearest dollar. "Internet egress" = bytes leaving to public internet (user downloads, cross-cloud). "Intra-region egress" = bytes between Scaleway PAR2 metal and Scaleway PAR2 Object Storage (or equivalent same-AS path).

### Scenario A: 10 TB stored, 100 TB internet, 50 TB intra-region

| Backend | Storage | Internet | Intra-region | Ops | **Total/mo** |
|---|---|---|---|---|---|
| Scaleway One-Zone-IA | $133 | ~$1,080 | $0 | $50 | **~$1,263** |
| R2 | $154 | $0 | (Scaleway-side egress not in scope) | $200 | **~$354** |
| B2 via CF | $61 | $0 | $0 | $50 | **~$111** |

Naive read: R2/B2 crush Scaleway. But our real egress shape is the opposite — most reads are intra-region. Re-run with realistic DaytoNah split (5 TB internet, 145 TB intra-region):

| Backend | Storage | Internet | Intra-region (Scaleway-side egress) | **Total/mo** |
|---|---|---|---|---|
| Scaleway One-Zone-IA | $133 | $54 | **$0** | **~$187** |
| R2 | $154 | $0 | 145 TB × €0.01 ≈ $1,566 | **~$1,720** |
| B2 | $61 | $0 | 145 TB × €0.01 ≈ $1,566 | **~$1,627** |

**Scaleway wins ~10× because intra-region is free and that dominates.**

### Scenario B: 100 TB stored, 1 PB internet egress

| Backend | Storage | Egress | **Total/mo** |
|---|---|---|---|
| Scaleway One-Zone-IA | $1,300 | ~$10,800 | **~$12,100** |
| R2 | $1,540 | $0 | **~$1,740** |
| B2 via CF | $610 | $0 | **~$610** |

At 1 PB egress R2/B2-via-CF beat Scaleway 7–20×.

### Scenario C: 1 PB stored, 10 PB internet egress

| Backend | Storage | Egress | **Total/mo** |
|---|---|---|---|
| Scaleway One-Zone-IA | $13,000 | ~$108,000 | **~$121,000** |
| R2 | $15,400 | $0 | **~$17,000** |
| B2 via CF | $6,100 | $0 (CF Bandwidth Alliance uncapped through CF) | **~$6,100** |

B2's 3×-storage free egress cap only applies to direct B2→user; through CF it's uncapped.

### Surprise-bill summary

- **Scaleway:** internet egress at scale ($108k/mo at 1 PB). Fix: front user downloads with Cloudflare; cache hard.
- **R2:** Class A on write-heavy (5B PUTs/mo = $22k). Fix: pack CAS into 256 MB packs.
- **B2 direct:** exceeding 3× egress cap. Fix: always serve through CF.

## 11. Latency benchmarks — snapshot resume from PAR2

Snapshot resume blocks on bytes feeding the page-fault handler. Planning estimates inferred from RTT, 10 Gbit/s NIC, 8 conn × 16 MB parts.

| Backend | TTFB p50 | TTFB p99 | Time-to-2GB |
|---|---|---|---|
| Scaleway Object (PAR2 intra-region) | 15–25 ms | 60–100 ms | 4–6 s |
| Garage on PAR2 metal | 5–10 ms | 30 ms | 3–5 s |
| SeaweedFS on PAR2 metal | 5–10 ms | 25 ms | 3–4 s |
| R2 (PAR2 → CF → R2 AMS) | 25–40 ms | 120–200 ms | 6–10 s |
| B2 (PAR2 → public peering) | 80–150 ms | 300–500 ms | 20–40 s |
| Tigris (PAR2 → public peering) | 30–60 ms | 150–250 ms | 8–15 s |

**Resume budget.** 1 GB warm-resume ≤3 s "instant", ≤8 s acceptable, >15 s noticeable. **B2 and Tigris out for hot reads.** R2 borderline. Scaleway-native and self-hosted fine. Re-benchmark with `s3bench` before v1 SLOs.

## 12. Multi-tenancy in the bucket

Single bucket + per-tenant prefix + IAM-scoped creds vs bucket-per-tenant.

**Single bucket + prefix.** Pros: one bucket to monitor, lifecycle/replication aggregate, no per-tenant provisioning, no bucket-count limit. Cons: blast radius on IAM bugs, shared per-bucket QPS, per-tenant retention needs per-prefix rule (~1000-rule cap).

**Bucket-per-tenant.** Pros: hard isolation, per-bucket lifecycle/KMS/audit, clean billing, revoke = delete. Cons: bucket-count limits, per-bucket overhead.

| Backend | Bucket limit | Per-prefix IAM | Per-bucket KMS |
|---|---|---|---|
| Scaleway | 100 (raise on req) | yes | yes (Key Manager) |
| R2 | 1000 | yes (token scope) | no native KMS |
| B2 | 100 | **no** (bucket-only) | per-bucket SSE |
| Tigris | high | yes | yes |
| Garage / SeaweedFS | unlimited | yes | self-managed |

**B2's lack of prefix IAM is the killer** — would force bucket-per-tenant.

**v1:** single bucket per data class (snapshots, cas, archive, backup), per-tenant prefix, session-scoped creds (≤1 h). Bucket-per-tenant only for enterprise BYOK later.

IAM policy (per-tenant, prefix-scoped):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:scw:object:par:bucket-snapshots/tenant-${aws:username}/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:scw:object:par:bucket-snapshots",
      "Condition": { "StringLike": { "s3:prefix": ["tenant-${aws:username}/*"] } }
    }
  ]
}
```

Lifecycle rule (per data class):

```json
{
  "Rules": [{
    "ID": "snapshots-cold-after-30d",
    "Filter": { "Prefix": "" },
    "Status": "Enabled",
    "Transitions": [{ "Days": 30, "StorageClass": "GLACIER" }],
    "Expiration": { "Days": 365 }
  }]
}
```

## 13. DR — backup of the backup

If Scaleway loses PAR2 (outage, account-compromise, deletion-by-mistake), what survives?

**Threat model:** (1) region outage — recover when region returns; (2) account compromise → region replication helps only if replica account is separate; (3) vendor lockout / ToS termination — *total loss without off-vendor copy*; (4) operator error.

**Defenses, layered.**

- **Versioning + Object Lock (governance mode) on hot buckets.** Defends #4 and partial #2. ~10–20% storage overhead at our churn.
- **Scaleway CRR PAR2 → AMS2.** Defends #1. Doubles storage cost — apply to irreplaceable subset only.
- **Off-Scaleway mirror to B2 EU Central.** Defends #2/#3. Separate B2 account, one-way push from a dedicated PAR2 worker signed with a control-plane-only secret (not production).

**Cost of off-Scaleway mirror for 10 TB irreplaceable subset:** $60/mo storage + ~$100/mo delta-sync egress ≈ **$160/mo.** Cheap insurance.

**Irreplaceable subset:** Postgres dumps, audit archives, golden CAS chunks (template bases we can't rebuild from upstream), snapshots tagged "DR-required." Not ephemeral session snapshots — those die with the region (accepted SLA).

**RTO/RPO v1:** RPO 24 h irreplaceable; RTO 4 h control plane; RTO 24 h customer snapshots ("best-effort 24 h" in ToS).

## 14. API gotchas

Every "S3-compatible" backend lies a little. Notable divergences:

- **Scaleway:** range GET incl. suffix; conditional PUT supported (2024+); presigned URL ≤7 d; eventual consistency on overwrites/DELETEs (weaker than AWS post-2020); unaborted multipart parts billed → set 7 d expiration lifecycle.
- **R2:** range GET counts as one Class B op (pricing only); conditional PUT supported; ≤7 d presigned; no cross-jurisdiction `CopyObject`; strong RAW everywhere; lifecycle is delete-only (no transitions — IA tier set per-bucket at create time).
- **B2:** range GET ok; **no conditional PUT** (use B2 native); ≤7 d presigned; **no S3 lifecycle transitions** (delete-only, per-bucket); incomplete multipart billed; **no prefix IAM** (see §12).
- **Tigris:** closest to AWS; conditional PUT, range GET, lifecycle all work; multi-region writes propagate async (RAW within writing region only).
- **Garage:** range GET, conditional PUT, multipart all work; lifecycle delete supported; transitions meaningless (one tier); CRDT-bounded staleness ~seconds.
- **SeaweedFS:** S3 gateway covers main API; lifecycle delete supported; transitions via "remote store" not standard S3 lifecycle; conditional PUT in 3.x.

**Practical rule.** Stick to PUT / GET / DELETE / ListObjectsV2 / multipart / CopyObject. Avoid Object Tagging (uneven), bucket policies in code (do via terraform), SELECT / Object Lambda entirely.

## 15. DaytoNah object storage v1 spec

**Pick:** Scaleway Object Storage PAR2, tiered classes, Glacier cold, plus off-Scaleway B2 mirror for DR.

**Class assignment.**

| Data | Class | Lifecycle |
|---|---|---|
| Snapshots (active + 24 h) | Standard | → One-Zone-IA @ 24 h → Glacier @ 30 d, expire @ 365 d |
| CAS chunks | One-Zone-IA | no transition; GC by refcount |
| Archive | One-Zone-IA | → Glacier @ 30 d, expire per user |
| PG dumps | One-Zone-IA + B2 mirror | → Glacier @ 7 d, 90 d (Scaleway); B2 cold 7 y |
| Audit archives | One-Zone-IA + B2 mirror | → Glacier @ 30 d, retain 7 y |

**Buckets** (per region, all versioned): `dn-prod-snapshots-par`, `dn-prod-cas-par`, `dn-prod-archive-par` (Object Lock 7 d), `dn-prod-backup-par` (Object Lock 30 d). DR mirrors in B2 EU Central for irreplaceable subset (one-way nightly push).

**Prefix layout** (hash-byte partition for shard spread):
- `tenant-{tid}/sandbox-{sid}/{ts}-{hash[0:2]}/{snap-id}.zst`
- `cas/{hash[0:2]}/{hash[2:4]}/{full-hash}.chunk`
- `tenant-{tid}/archive/{yyyy}/{mm}/{sandbox-id}.tar.zst`
- `pg/{cluster}/{date}/...`, `audit/{date}/{shard}.jsonl.zst`

**IAM.** Two-tier: long-lived service creds (control plane, all buckets) + session creds (≤1 h, prefix-scoped to one sandbox). Sandbox process gets no direct bucket access; host proxies. Presigned URLs only for time-limited customer exports.

**Expected bill.**

| Scale | Storage | Ops | Egress (CF) | DR | **Total/mo** |
|---|---|---|---|---|---|
| 1k | 3 TB → €36 | $0 | $50 | $10 | **~$110** |
| 100k | 240 TB → €1,700 | $100 | $1,500 | $800 | **~$4,200** |
| 1M (plan) | 2.4 PB → €14,400 | $200 | $10,000 | $3,000 | **~$30,000** |

At 1M, re-evaluate self-hosted SeaweedFS — could halve the bill at 1 FTE cost.

**v1 doesn't promise:** cross-region read SLA; BYOK/CMEK; cold restore <4 h; direct customer S3 access; non-EU snapshot mirror; per-tenant egress allowance.

## 16. Concerns log

Top 5 risks of the chosen path (Scaleway One-Zone-IA hot + Glacier cold + B2 DR mirror).

1. **Scaleway internet egress balloons at scale** ($108k/mo at 1 PB). *Fix:* always front user downloads with Cloudflare; cache aggressively (<10% miss); never expose raw bucket URLs.
2. **Single-region blast radius — PAR2 outage takes us down.** *Fix:* enable Scaleway CRR PAR2→AMS2 for irreplaceable subset; nightly off-Scaleway sync to B2; document "ephemeral snapshots may be lost" for the rest.
3. **Snapshot resume p99 latency drift on noisy Object front-end** (no published SLO). *Fix:* `s3bench` weekly into a metric; if p99 TTFB >200 ms for 7 d, escalate or shift hot tier to per-host NVMe cache.
4. **Glacier restore charges during incident response** (€45 per panicky 5 TB restore, easy to repeat). *Fix:* lifecycle-to-Glacier only for data we don't expect to read; treat Glacier as "delete-with-grace."
5. **Lifecycle rule typo deletes hot data** (`Days: 30 → DELETE` instead of `→ GLACIER` is unrecoverable). *Fix:* versioning on all prod buckets, Object Lock (governance, 7 d) on snapshots/CAS, two-person review on lifecycle terraform, alarm on `BucketSize` deltas >10% d/d.

---

*End of 06c. Sibling files: 06 (storage/images/snapshots), 06b (tiering/GC/lifecycle), 02 (Scaleway bare metal).*
