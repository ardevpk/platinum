#!/usr/bin/env bash
# Audit every template rootfs on the fleet for the runtime tools the build
# is contractually supposed to install (ip, insmod, mount) — the tools that
# the pre-PR#15 builder silently dropped on debian-family images (apt could
# not run gpgv without /proc in the chroot; `|| true` swallowed the failure;
# templates shipped without iproute2/kmod — the kortix/computer incident).
#
# Run from the operator's laptop, same conventions as infra/deploy-hosts.sh:
#
#   infra/audit-templates.sh                  # every host alias matching dnah-h*
#   infra/audit-templates.sh dnah-h1 dnah-h2  # explicit subset
#
# Read-only: rootfs images are loop-mounted ro and unmounted immediately.
# Running VMs are never touched (their rootfs is a per-VM copy under
# /var/dnah/data/vms/, not the template image this audits).
#
# Output: one TSV line per template per host —
#   host  template-dir  ip  insmod  mount  dnah-ka  size
# followed by a BROKEN summary. Directory names embed the org + template
# name (org_<org>__<name>); map them to API names/images on the CP with:
#   SELECT name, image, state FROM templates WHERE rootfs_path LIKE '%<dir>%';
# Rebuild a broken one by POSTing the same image to /v1/templates/from-image
# (after rolling the fixed builder — infra/deploy-hosts.sh asserts that).
set -euo pipefail

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }

if [ "$#" -gt 0 ]; then
  HOSTS=("$@")
else
  mapfile -t HOSTS < <(grep -E '^Host dnah-h[0-9]+' ~/.ssh/config 2>/dev/null \
    | awk '{print $2}' | sort -u)
fi
[ "${#HOSTS[@]}" -gt 0 ] || { echo "no dnah-h* hosts in ~/.ssh/config (or no args given)"; exit 1; }
log "auditing templates on ${#HOSTS[@]} host(s): ${HOSTS[*]}"

TSV="$(mktemp)"
trap 'rm -f "$TSV"' EXIT
echo -e "host\ttemplate\tip\tinsmod\tmount\tdnah-ka\tsize" > "$TSV"

for H in "${HOSTS[@]}"; do
  log "$H"
  # The remote loop mounts each image ro under a private mountpoint and
  # always unmounts before moving on — a leaked ro loop mount is harmless
  # but untidy, so teardown is unconditional.
  ssh "$H" 'sudo bash -s' <<'REMOTE' | sed "s/^/$H\t/" >> "$TSV" || echo "!  $H audit failed (ssh)" >&2
set -u
mp=$(mktemp -d)
trap 'umount "$mp" 2>/dev/null; rmdir "$mp" 2>/dev/null' EXIT
for d in /var/dnah/data/templates/*/; do
  n=$(basename "$d")
  [ "$n" = "_kernel" ] && continue
  rfs="$d/rootfs.ext4"
  [ -f "$rfs" ] || continue
  if ! mount -o loop,ro "$rfs" "$mp" 2>/dev/null; then
    echo -e "$n\tmount-failed\tmount-failed\tmount-failed\tmount-failed\t-"
    continue
  fi
  # [ -e || -L ]: alpine's tools are absolute symlinks into /bin/busybox that
  # resolve in-guest but dangle when inspected from the host — same caveat as
  # the builder's own /bin/sh and dep-gate checks.
  have() { local p; for p in "$@"; do [ -e "$mp/$p" ] || [ -L "$mp/$p" ] && return 0; done; return 1; }
  ip_st=MISSING;  have sbin/ip usr/sbin/ip bin/ip usr/bin/ip                                  && ip_st=ok
  ins_st=MISSING; have sbin/insmod usr/sbin/insmod bin/insmod usr/bin/insmod usr/bin/kmod bin/kmod && ins_st=ok
  mnt_st=MISSING; have bin/mount usr/bin/mount sbin/mount usr/sbin/mount                      && mnt_st=ok
  ka_st=absent;   have usr/local/bin/dnah-ka sbin/dnah-ka                                     && ka_st=ok
  echo -e "$n\t$ip_st\t$ins_st\t$mnt_st\t$ka_st\t$(du -h "$rfs" | cut -f1)"
  umount "$mp" 2>/dev/null
done
REMOTE
done

echo
column -t -s$'\t' "$TSV"
echo
BROKEN=$(awk -F'\t' 'NR>1 && ($3=="MISSING" || $4=="MISSING" || $5=="MISSING")' "$TSV")
if [ -n "$BROKEN" ]; then
  printf "\033[31m✗ BROKEN templates (missing contractual tools) — rebuild these:\033[0m\n"
  echo "$BROKEN" | column -t -s$'\t'
  echo
  echo "Map dir → API name/image on the CP:  SELECT name, image, state FROM templates WHERE rootfs_path LIKE '%<dir>%';"
  echo "Then rebuild via POST /v1/templates/from-image with the same image (fixed builder required — roll infra/deploy-hosts.sh first)."
  exit 3
else
  printf "\033[32m✓ all templates carry ip + insmod + mount\033[0m\n"
fi
