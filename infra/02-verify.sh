#!/usr/bin/env bash
# Platinum — verify host hardening took effect AFTER reboot.
#
# Run modes (env-controlled):
#   default        — full check, exits 1 on any err (use post-reboot)
#   PT_VERIFY_LENIENT=1 — every err becomes a warn, exits 0 always
#                        (use during install BEFORE reboot, or on
#                        sandbox-only hosts that don't run Postgres)
#   PT_VERIFY_ROLE=sandbox — skip CP-specific checks (Postgres, DB roles)

set -euo pipefail
LENIENT="${PT_VERIFY_LENIENT:-0}"
ROLE="${PT_VERIFY_ROLE:-host}"   # host | sandbox | cp

ok()   { printf "\033[32m✓\033[0m %s\n" "$*"; }
warn() { printf "\033[33m⚠\033[0m %s\n" "$*"; }
err()  {
  if [ "$LENIENT" = "1" ]; then
    printf "\033[33m⚠\033[0m %s (would-fail; lenient mode)\n" "$*"
  else
    printf "\033[31m✗\033[0m %s\n" "$*"
    FAIL=1
  fi
}
FAIL=0

echo "═════ Platinum host verify ═════"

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
if mountpoint -q /var/platinum/data; then
  if xfs_info /var/platinum/data 2>/dev/null | grep -q 'reflink=1'; then
    ok "/var/platinum/data XFS reflink=1"
  else
    err "/var/platinum/data XFS reflink missing"
  fi
else
  warn "/var/platinum/data not mounted (re-run bootstrap if nvme1n1 was missing)"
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

# 9. Service user + kvm membership (Unix user is still named `platinum` —
# load-bearing identifier owned by /var/platinum/data/ etc., rename is a
# separate migration). The kvm-group check is on the SAME user.
id platinum >/dev/null 2>&1 && ok "service user 'platinum' exists" || err "service user 'platinum' missing"
groups platinum 2>/dev/null | grep -qw kvm && ok "'platinum' is in kvm group" || err "'platinum' NOT in kvm group"

# 10. Postgres — CP-only. Skip on sandbox hosts (PT_VERIFY_ROLE=sandbox).
if [ "$ROLE" != "sandbox" ]; then
  if pg_isready -h 127.0.0.1 -U platinum_admin -d platinum -t 3 >/dev/null 2>&1; then
    ok "Postgres reachable"
  else
    warn "Postgres not reachable (run bootstrap, or check service)"
  fi
else
  ok "Postgres check skipped (PT_VERIFY_ROLE=sandbox)"
fi

# 11. nftables
nft list table inet platinum_filter >/dev/null 2>&1 && ok "nftables platinum_filter loaded" || warn "nftables filter missing"

echo ""
[ "$FAIL" -eq 0 ] && echo "✅ all critical checks passed" || { echo "❌ FAIL — fix above before continuing"; exit 1; }
