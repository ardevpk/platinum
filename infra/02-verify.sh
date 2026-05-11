#!/usr/bin/env bash
# DaytoNah — verify host hardening took effect after reboot.
# Reference: research/08b §5 (35 controls), 11 §19.2 (CH requirements).

set -euo pipefail
ok()   { printf "\033[32m✓\033[0m %s\n" "$*"; }
warn() { printf "\033[33m⚠\033[0m %s\n" "$*"; }
err()  { printf "\033[31m✗\033[0m %s\n" "$*"; FAIL=1; }
FAIL=0

echo "═════ DaytoNah host verify ═════"

# 1. KVM
[ -e /dev/kvm ] && ok "/dev/kvm present" || err "/dev/kvm missing"

# 2. SMT
SMT=$(cat /sys/devices/system/cpu/smt/active 2>/dev/null || echo "?")
[ "$SMT" = "0" ] && ok "SMT disabled (security per 08 §16)" || warn "SMT state: $SMT (expected 0)"

# 3. IOMMU
if dmesg 2>/dev/null | grep -qiE 'IOMMU enabled|AMD-Vi'; then
  ok "AMD IOMMU active"
else
  warn "IOMMU not detected in dmesg (may need privilege to read)"
fi

# 4. Lockdown mode
LD=$(cat /sys/kernel/security/lockdown 2>/dev/null || echo "?")
case "$LD" in
  *"[integrity]"*|*"[confidentiality]"*) ok "lockdown=$LD" ;;
  *) warn "lockdown=$LD (Secure Boot may not be enabled)" ;;
esac

# 5. cgroupsv2
if mountpoint -q /sys/fs/cgroup; then
  ok "cgroupsv2 mounted"
else
  err "cgroupsv2 not mounted"
fi

# 6. Hugepages
HP_TOTAL=$(awk '/HugePages_Total/{print $2}' /proc/meminfo)
[ "${HP_TOTAL:-0}" -ge 1024 ] && ok "HugePages_Total=$HP_TOTAL" || warn "HugePages_Total=$HP_TOTAL (expected ≥1024)"

# 7. XFS reflink
if mountpoint -q /var/dnah/data; then
  if xfs_info /var/dnah/data 2>/dev/null | grep -q 'reflink=1'; then
    ok "/var/dnah/data XFS reflink=1"
  else
    err "/var/dnah/data XFS reflink missing"
  fi
else
  warn "/var/dnah/data not mounted (re-run bootstrap if nvme1n1 was missing)"
fi

# 8. Spectre/MDS mitigations summary
echo ""
echo "── CPU vulnerability mitigations ──"
for f in /sys/devices/system/cpu/vulnerabilities/*; do
  v=$(cat "$f" 2>/dev/null)
  case "$v" in
    *Mitigation*|*Not\ affected*) ok "$(basename $f): $v" ;;
    *) warn "$(basename $f): $v" ;;
  esac
done

# 9. daytonah user + group
id daytonah >/dev/null 2>&1 && ok "user 'daytonah' exists" || err "user 'daytonah' missing"
groups daytonah 2>/dev/null | grep -qw kvm && ok "daytonah in kvm group" || err "daytonah NOT in kvm group"

# 10. Postgres
if pg_isready -h 127.0.0.1 -U daytonah_admin -d daytonah -t 3 >/dev/null 2>&1; then
  ok "Postgres reachable"
else
  warn "Postgres not reachable (run bootstrap, or check service)"
fi

# 11. nftables
nft list table inet daytonah_filter >/dev/null 2>&1 && ok "nftables daytonah_filter loaded" || warn "nftables filter missing"

echo ""
[ "$FAIL" -eq 0 ] && echo "✅ all critical checks passed" || { echo "❌ FAIL — fix above before continuing"; exit 1; }
