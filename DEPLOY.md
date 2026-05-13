# DEPLOY.md — provisioning a fresh DaytoNah host

End-to-end deploy guide. Goes from "blank Scaleway bare-metal box" to "live API at `http://<your_ip>:3000`".

## Hardware requirements

- Linux x86_64 with KVM (`/dev/kvm` exists).
- ≥ 4 cores (more is better; 6+ recommended).
- ≥ 16 GB RAM (more = more sandboxes).
- ≥ 100 GB local NVMe.
- Public IP for the bare-metal box.

Tested on **Scaleway EM-B130E-NVMe-64G** (AMD EPYC 4245P, 6c, 60GB, 2× 1.02TB NVMe RAID1) in PAR2.

## Step-by-step

### 1. Provision the box

Pick any bare-metal provider with KVM access. Ubuntu 24.04 LTS is what we run on. The bootstrap script at `infra/01-bootstrap.sh` handles the rest.

```sh
# from the box, as root
git clone https://github.com/kubet/daytonah /opt/daytonah
cd /opt/daytonah/infra
sudo ./01-bootstrap.sh   # KSPP sysctls, GRUB cmdline, XFS loop file, daytonah user, Postgres 16
sudo reboot              # apply nosmt, lockdown=integrity, hugepages
```

After reboot:

```sh
sudo /opt/daytonah/infra/02-verify.sh   # confirm SMT off, KSM available, /dev/kvm present
sudo /opt/daytonah/infra/03-network.sh  # creates dnah-br0 (10.42.0.1/16), nftables NAT, persistence
sudo /opt/daytonah/infra/ch/install.sh  # installs cloud-hypervisor v51.1 + ch-remote
```

### 2. Build the base template

```sh
cd /opt/daytonah/infra/scripts
sudo ./get-vmlinux.sh                # uses the host kernel as the guest vmlinux
sudo ./build-guest-rootfs.sh         # alpine 3.20 + invm-agent + sshd + dnah-init
```

Or build from a Docker image:

```sh
sudo ./template-from-docker.sh python:3.13-slim dnah-python --size-mb 768
```

### 3. Build the Go agents

```sh
cd /opt/daytonah/host-agent
go build -o /usr/local/bin/host-agent ./cmd/host-agent

cd /opt/daytonah/invm-agent
CGO_ENABLED=0 GOOS=linux go build -ldflags='-s -w' -o /var/dnah/data/builds/invm-agent ./cmd/invm-agent
# Bake invm-agent into the rootfs (see template-from-docker.sh / build-guest-rootfs.sh
# for the mount-loop-and-cp pattern).
```

### 4. Install the control-plane and edge-proxy

```sh
cd /opt/daytonah/control-plane
bun install
# DB migrations:
bunx drizzle-kit push   # creates orgs, hosts, sandboxes, etc. in the local Postgres

cd /opt/daytonah/edge-proxy
bun install
```

### 5. systemd units

The bootstrap script writes `/etc/systemd/system/daytonah-*.service` for:

- `daytonah-network.service`     — bridge + NAT (Type=oneshot, applied at boot)
- `daytonah-control-plane.service` — Bun API on :3000
- `daytonah-host-agent.service`  — Go agent (runs as root, polls control plane)
- `daytonah-edge-proxy.service`  — Bun reverse proxy on :80

Enable + start:

```sh
sudo systemctl enable --now daytonah-network daytonah-control-plane daytonah-host-agent daytonah-edge-proxy
```

Verify:

```sh
sudo systemctl status daytonah-control-plane daytonah-host-agent daytonah-edge-proxy
curl http://127.0.0.1:3000/health
```

### 6. Enable KSM (memory dedup across snapshot clones)

```sh
echo 1    | sudo tee /sys/kernel/mm/ksm/run
echo 1000 | sudo tee /sys/kernel/mm/ksm/pages_to_scan
echo 100  | sudo tee /sys/kernel/mm/ksm/sleep_millisecs
# Persist:
cat <<EOF | sudo tee /etc/tmpfiles.d/daytonah-ksm.conf
w /sys/kernel/mm/ksm/run - - - - 1
w /sys/kernel/mm/ksm/pages_to_scan - - - - 1000
w /sys/kernel/mm/ksm/sleep_millisecs - - - - 100
EOF
```

### 7. Smoke test

```sh
curl http://127.0.0.1:3000/health

# create a sandbox — set DNAH_ADMIN_TOKEN from your env first
export DNAH_ADMIN_TOKEN="$(grep '^ADMIN_TOKEN=' /etc/systemd/system/daytonah-control-plane.service.d/*.conf 2>/dev/null | head -1 | cut -d= -f3- | tr -d ' \"')"
curl -X POST http://127.0.0.1:3000/v1/sandboxes \
  -H "Authorization: Bearer $DNAH_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"template":"dnah-base","ram_mb":256}'

# wait for it to reach state=running (~10 s for first cold boot, then sub-50 ms via warm pool)
```

Run the verify scripts:

```sh
bash verify/e2e.sh
bash verify/snap-restore-e2e.sh
bash verify/stop-start-e2e.sh
bash verify/ws-proxy-e2e.sh
```

## Adding a second host (multi-host cluster)

Same steps 1-3 + 6 on the new host. For step 4-5, configure the host agent to point at the existing control plane's DATABASE_URL and the same `dnah-br0` subnet (different IP range allocated by your scheduler). The new host registers itself into the `hosts` table on first heartbeat; the scheduler picks it up automatically.

## GPU support (VFIO passthrough)

DaytoNah supports per-sandbox GPU passthrough via Cloud Hypervisor's `--device` flag.
Mechanism is wired (scheduler accounts for `gpu_total/gpu_allocated`, `host-agent`
detects + assigns), but requires host prep.

### Host prep

1. Enable IOMMU in the kernel cmdline (already on for Intel: `intel_iommu=on iommu=pt`;
   AMD: `amd_iommu=on iommu=pt`).
2. Identify GPU PCI BDFs:
   ```
   lspci -nn | grep -E 'VGA|3D|NVIDIA'
   # e.g. 0000:01:00.0 NVIDIA Corporation
   ```
3. Bind to vfio-pci (replace `10de:2230` with your vendor:device):
   ```
   echo "vfio-pci" | sudo tee /sys/bus/pci/drivers_probe
   echo "10de 2230" | sudo tee /sys/bus/pci/drivers/vfio-pci/new_id
   echo "0000:01:00.0" | sudo tee /sys/bus/pci/drivers/vfio-pci/bind
   ```
4. host-agent auto-detects vfio-bound GPUs at register. Override with env if needed:
   ```
   GPU_PCIS=0000:01:00.0,0000:02:00.0
   ```

### Usage

```sh
curl -X POST $API/v1/sandboxes \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template":"dnah-cuda","ram_mb":8192,"cpu":4,"gpus":1}'
```

Scheduler picks a host with `gpu_total - gpu_allocated >= gpus`. host-agent claims
specific BDFs from its pool, passes them to CH as `--device path=/sys/bus/pci/devices/<bdf>,iommu=on`,
and releases on stopVM/delete.

## Production hardening checklist

- [ ] Override `ADMIN_TOKEN` (the dev default refuses to start when `DNAH_PRODUCTION=1`). Generate with `openssl rand -hex 32`.
- [ ] Override `EDGE_HMAC_SECRET` (same hard-stop rule). Generate with `openssl rand -hex 32`.
- [ ] Override `DATABASE_URL` so it doesn't include the `devpass_change_me` placeholder.
- [ ] Front the edge proxy with Caddy / nginx + Let's Encrypt for TLS.
- [ ] Enable per-org quotas (see GAPS.md N6).
- [ ] Set up Postgres backup (pg_basebackup nightly + WAL archiving).
- [ ] Set up log shipping for systemd journal (vector → Loki/S3).
- [ ] Add Prometheus scrape (see GAPS.md N7).
- [ ] Disable the dev `dnah-base` template; bake org-specific templates with locked-down sshd.
- [ ] Set up host firewall: only allow public traffic on 80, 443, 22 (admin); hide 3000.

## Operational runbook

```sh
# Status
sudo systemctl status daytonah-control-plane daytonah-host-agent daytonah-edge-proxy

# Logs
sudo journalctl -u daytonah-control-plane -f
sudo journalctl -u daytonah-host-agent -f

# DB
sudo -u postgres psql daytonah

# KSM dedup status
echo "$(($(cat /sys/kernel/mm/ksm/pages_sharing) * 4 / 1024)) MB merged"

# Force snapshot template rebuild
sudo rm -rf /var/dnah/data/snapshot-templates && sudo systemctl restart daytonah-control-plane

# Drain a sandbox manually
curl -X DELETE http://127.0.0.1:3000/v1/sandboxes/sbx_xxx -H 'Authorization: Bearer ...'

# Restart everything
sudo systemctl restart daytonah-control-plane daytonah-host-agent daytonah-edge-proxy
```
