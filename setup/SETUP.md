# DaytoNah — Setup Notes

Running log of provisioning + bring-up. Updated as we go.

## Status: ⏳ bare metal installing, env staged

### Done
- [x] SSH keypair generated: `~/.ssh/daytonah_ed25519` (Ed25519, no passphrase)
  - Fingerprint: `SHA256:5NVKCdOI09LkpldjbAuKCZwIdyYqK/E2EjjxQZbiS6E`
  - Public key registered with Scaleway as `daytonah-vukasin`
- [x] Scaleway organization: **Kortix AI Corp** / project: **justavps-6**
- [x] Region: **PAR2** (fr-par-2) — note: actual zone is PAR2, not PAR1
- [x] Bare metal SKU: **`EM-B130E-NVMe-64G`** (Beryllium), hourly billing
  - 1× AMD EPYC 4245P, 6C/12T @ 3.9GHz
  - 64 GB DDR5
  - 2× 1.02 TB NVMe
  - €0.315/hour (~€53 for full week 24/7)
- [x] OS: Ubuntu 24.04 LTS (Noble Numbat), default partitions, no cloud-init
- [x] **Public IP: `51.159.202.231`**
- [x] Resource ID: `2d541139-882c-4c3b-bd87-0c2d2b893ab8`
- [x] SSH config entry added — connect with `ssh daytonah-host-01` or `ssh daytonah-host`
- [x] Project env files: `.env.example`, `.env.local`, `.gitignore`

### In progress
- [ ] Bare metal install (Scaleway shows status "Installing…", ETA 5–30 min more)
  - SSH probe at 16:31 → port 22 timed out (still installing, expected)
  - Re-probe every few minutes, or wait for Scaleway "ready" email

### Blocked / waiting on user
- [ ] Scaleway API access key + secret key (generate at console → IAM → API Keys → Generate)
- [ ] Confirm domain name (e.g., `daytonah.com`? something else?)
- [ ] Create Scaleway Managed Postgres instance (small, PAR2)
- [ ] Create 3 Object Storage buckets (PAR2): `dnah-cas-par2` (One-Zone-IA), `dnah-glacier-par2` (Glacier), `dnah-public-par2` (Standard, public-read)
- [ ] Decide Cloudflare for DNS (recommended) and generate API token if yes

### Next after host is up
1. Add SSH config entry — `ssh daytonah-host` shortcut
2. Validate KVM works (`ls /dev/kvm`, `lscpu | grep -i virt`)
3. Disk inventory: `lsblk`, NVMe layout
4. Apply KSPP host-hardening sysctls (file 08 §6, 08b §5)
5. Disable SMT (file 08 §16, 08b §3)
6. Install Cloud Hypervisor v51.1 (file 11 §19)
7. Install KVM tools, build minimal vmlinux for guests
8. **Day 1–2 cold-start benchmark gate** (file 11 §19.4) — decide CH vs FC fallback

### Then in parallel
- Create Scaleway Managed Postgres (DB-DEV-S, PAR1)
- Create Object Storage buckets (3× per file 06c §15)
- Set up domain + Cloudflare DNS
- Generate API keys

---

## Cost tracking

| Item | Hourly | Weekly est. | Status |
|---|---|---|---|
| Bare metal `EM-B130E-NVMe-64G` | €0.315 | ~€53 | provisioning |
| Postgres DB-DEV-S | ~€0.02 | ~€3 | not yet |
| Object Storage (dev volume) | negligible | ~€1 | not yet |
| **Total** | | **~€57/week** | |

Destroy resources at end of trial if not continuing → no further charges.
