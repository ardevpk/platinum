#!/usr/bin/env bash
# Build the FULL-capacity SINGLE data volume: RAID0 across every free large NVMe data
# partition -> xfs(reflink=1) labelled `platinum-data`, which 01-bootstrap.sh then mounts
# at /var/platinum/data (native, no loop, whole disk). Run ONCE on a host installed with
# a SMALL OS slice (the rest of both drives left as free data partitions — see
# docs/host-disk-layout.md). For a stock whole-disk-RAID1 install there's nothing to do
# here (bootstrap uses the auto-full loop; full raw capacity needs the OS-small reinstall).
#
# SAFETY: only consumes NVMe partitions that are >100 GiB, NOT mounted, and NOT a member
# of any md/RAID array — so it can never touch the partition(s) holding the running OS.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "must run as root"; exit 1; }
LABEL=platinum-data

if blkid -L "$LABEL" >/dev/null 2>&1; then
  echo "platinum-data already exists: $(blkid -L "$LABEL") — nothing to do."; exit 0
fi

# Candidate data partitions: NVMe parts, unmounted, not RAID members, >100 GiB.
parts=()
while read -r name fstype mnt; do
  dev="/dev/$name"
  [ -n "$mnt" ] && continue
  [ "$fstype" = linux_raid_member ] && continue
  sz=$(blockdev --getsize64 "$dev" 2>/dev/null || echo 0)
  [ "$sz" -lt $((100*1024*1024*1024)) ] && continue
  parts+=("$dev")
done < <(lsblk -rno NAME,FSTYPE,MOUNTPOINT,TYPE | awk '$4=="part" && $1 ~ /^nvme/ {print $1, $2, $3}')

if [ "${#parts[@]}" -eq 0 ]; then
  echo "No free large NVMe data partitions found — looks like a stock whole-disk install."
  echo "Full capacity needs an OS-small reinstall (docs/host-disk-layout.md); bootstrap will"
  echo "use the auto-full loop meanwhile."
  lsblk; exit 1
fi

echo "Will build '$LABEL' (RAID0, xfs reflink=1) from:"; printf '   %s (%s GiB)\n' \
  $(for p in "${parts[@]}"; do echo "$p $(( $(blockdev --getsize64 "$p")/1024/1024/1024 ))"; done)
if [ "${1:-}" != "--yes" ]; then read -rp "These will be WIPED. Proceed? (y/N) " a; [ "$a" = y ] || { echo aborted; exit 1; }; fi

if [ "${#parts[@]}" -ge 2 ]; then
  TARGET=/dev/md/ptdata
  mdadm --create "$TARGET" --level=0 --raid-devices="${#parts[@]}" --run "${parts[@]}"
  mdadm --detail --scan | grep -i ptdata >> /etc/mdadm/mdadm.conf 2>/dev/null || true
  update-initramfs -u >/dev/null 2>&1 || true
else
  TARGET="${parts[0]}"   # single data partition — no RAID needed, still one volume
fi
mkfs.xfs -m reflink=1 -L "$LABEL" -f "$TARGET"
sz=$(blockdev --getsize64 "$TARGET" 2>/dev/null || echo 0)
echo "Done: $LABEL on $TARGET (~$(( sz/1000/1000/1000/10*10/100 )).$(( sz/1000/1000/1000%100/10 )) TB)."
echo "Run install.sh / 01-bootstrap.sh next — it auto-mounts LABEL=$LABEL at /var/platinum/data"
echo "(native xfs reflink, full disk; no loop)."
