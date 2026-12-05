#!/usr/bin/env bash
# Shared-volume perf rig lifecycle (RIG.md). Runs from the Mac; drives both hosts over ssh.
#
#   rig.sh status                 what runs where, versions, FDB health, mounts
#   rig.sh up                     start FDB, MinIO, metad (B) and the firewall rule; idempotent
#   rig.sh down                   unmount every bench client, stop metad and MinIO (FDB stays)
#   rig.sh reset                  down + wipe the store (FDB keys, bucket, metad chunk cache) + init + up
#   rig.sh deploy [WORKTREE]      build pt-sharedfs (static client + -tags fdb metad) from WORKTREE's
#                                 working tree (default: this checkout) on B, install on both hosts,
#                                 restart metad. Uncommitted changes are included (version says -dirty).
#   rig.sh metad-args 'ARGS'      replace METAD_ARGS (restart metad); prints the old line first
#   rig.sh plp on|off|status      "plp" disk profile: the NVMe write caches of BOTH hosts set to
#                                 "write through", so the kernel sends no cache flush and fsync costs
#                                 what it does on a datacenter NVMe with power-loss protection (prod:
#                                 PM9A3). The rig's client NVMe (no PLP) pay 1-5 ms per flush. While on,
#                                 a power cut of a rig host can lose its last writes. Lost at reboot.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/rig.env" ] && . "$HERE/rig.env"
A=${SFSPERF_A:-ubuntu@100.85.91.114}   # allen-metal: measured client
B=${SFSPERF_B:-ubuntu@100.84.113.65}   # jang: FDB + MinIO + metad + 2nd client
A_PUB=${SFSPERF_A_PUB:-51.159.203.248}
KEY=${SFSPERF_KEY:-$HOME/.ssh/id_ed25519}
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=10)
on() { local h=$1; shift; "${SSH[@]}" "$h" "$@"; }
# Several agents share the rig: anything that changes B or runs load takes B's lock in the
# SAME ssh call (RIG.md, "Sharing the rig"): flock -w 1800 /tmp/sfsperf.lock timeout 900 <cmd>.
onB_locked() { local q; q=$(printf '%q' "$1"); "${SSH[@]}" "$B" "flock -w 1800 /tmp/sfsperf.lock timeout 900 bash -c $q"; }

fw_rule() {
  # jang's platinum base firewall drops new inbound TCP; let A reach metad (7700 ops, 7701 chunks).
  # Not persistent: a firewall reload or reboot drops it; `up` re-adds it.
  on "$B" "sudo nft -a list chain inet platinum_filter input | grep -q sfsperf-rig || {
    H=\$(sudo nft -a list chain inet platinum_filter input | grep 'ct state new drop' | grep -o 'handle [0-9]*' | cut -d' ' -f2)
    sudo nft insert rule inet platinum_filter input position \$H ip saddr $A_PUB tcp dport 7700-7701 accept comment '\"sfsperf-rig\"'; }"
}

unmount_all() {
  for h in "$A" "$B"; do
    on "$h" 'for m in $(awk '"'"'$3=="fuse.sfs2" && $2 ~ /sfsperf/ {print $2}'"'"' /proc/mounts); do sudo umount -l "$m"; done
             sudo pkill -f "/srv/sfsperf/bin/pt-sharedfs mount" || true; sudo rm -rf /srv/sfsperf/client/*' || true
  done
}

case "${1:-status}" in
status)
  echo "== B ($B)"
  on "$B" 'for u in foundationdb sfsperf-minio sfsperf-metad; do printf "%-16s %s\n" $u $(systemctl is-active $u); done
           /srv/sfsperf/bin/pt-sharedfs-fdb version; grep -h "metad listening" /srv/sfsperf/metad/metad.log | tail -1 | cut -c1-220
           fdbcli --exec "status minimal" --timeout 10
           sudo nft -a list chain inet platinum_filter input | grep -c sfsperf-rig | sed "s/^/firewall rule present: /"
           df -h /srv/sfsperf | tail -1; awk '"'"'$3=="fuse.sfs2"'"'"' /proc/mounts'
  echo "== A ($A)"
  on "$A" 'sudo /srv/sfsperf/bin/pt-sharedfs version; df -h /var/platinum/data | tail -1; awk '"'"'$3=="fuse.sfs2"'"'"' /proc/mounts
           timeout 3 bash -c "</dev/tcp/51.159.110.98/7700" && echo "metad reachable from A" || echo "metad NOT reachable from A (run rig.sh up)"'
  ;;
up)
  onB_locked 'sudo systemctl start foundationdb sfsperf-minio && sleep 2 && sudo systemctl start sfsperf-metad && sleep 2 && systemctl is-active sfsperf-metad'
  fw_rule
  "$0" status
  ;;
down)
  unmount_all
  onB_locked 'sudo systemctl stop sfsperf-metad sfsperf-minio; systemctl is-active sfsperf-metad sfsperf-minio || true'
  ;;
reset)
  unmount_all
  onB_locked 'set -e; sudo systemctl stop sfsperf-metad
    fdbcli --exec "writemode on; clearrange \"\" \\xff" --timeout 60
    . /srv/sfsperf/s3.env; python3 - <<PY
import boto3
s=boto3.resource("s3",endpoint_url="http://127.0.0.1:9300",aws_access_key_id="$S3_ACCESS_KEY",aws_secret_access_key="$S3_SECRET_KEY",region_name="us-east-1")
s.Bucket("sfsperf").objects.all().delete(); print("bucket emptied")
PY
    sudo rm -rf /srv/sfsperf/metad/chunks /srv/sfsperf/metad/files-cache; mkdir -p /srv/sfsperf/metad/chunks
    /srv/sfsperf/bin/pt-sharedfs-fdb metad-init -kv fdb -cluster /etc/foundationdb/fdb.cluster -prefix sfs
    sudo systemctl start sfsperf-metad; sleep 2; systemctl is-active sfsperf-metad'
  fw_rule
  ;;
deploy)
  WT=$(cd "${2:-$HERE/../..}" && pwd)
  SHA=$(git -C "$WT" rev-parse --short=12 HEAD)
  [ -z "$(git -C "$WT" status --porcelain -- hosts/sharedfs hosts/volfmt)" ] || SHA="$SHA-dirty"
  echo "deploying git:$SHA from $WT"
  on "$B" "rm -rf /srv/sfsperf/src/$SHA && mkdir -p /srv/sfsperf/src/$SHA"
  (cd "$WT" && COPYFILE_DISABLE=1 tar --no-xattrs -cf - --exclude .git hosts/sharedfs hosts/volfmt infra/fdb infra/build-host-binaries.sh) | on "$B" "tar -xf - -C /srv/sfsperf/src/$SHA"
  onB_locked "set -e; cd /srv/sfsperf/src/$SHA; export GOTOOLCHAIN=go1.26.10 VERSION=git:$SHA PT_FDB_CACHE=/srv/sfsperf/dl/fdbcache
    infra/fdb/build-sharedfs-fdb.sh --native >/dev/null
    (cd hosts/sharedfs && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -X main.version=git:$SHA' -o ../../dist/pt-sharedfs ./cmd/sharedfs \
       && CGO_ENABLED=0 go build -trimpath -o ../../dist/sfsload ./cmd/sfsload)
    sudo install -m 0755 dist/pt-sharedfs-fdb dist/pt-sharedfs dist/sfsload /srv/sfsperf/bin/
    sudo systemctl restart sfsperf-metad; sleep 2; systemctl is-active sfsperf-metad; /srv/sfsperf/bin/pt-sharedfs version"
  on "$B" "cat /srv/sfsperf/src/$SHA/dist/pt-sharedfs" | on "$A" "cat > /tmp/pt-sharedfs.new && sudo install -m 0755 /tmp/pt-sharedfs.new /srv/sfsperf/bin/pt-sharedfs && sudo /srv/sfsperf/bin/pt-sharedfs version"
  ;;
metad-args)
  [ -n "${2:-}" ] || { echo "usage: rig.sh metad-args 'ARGS'" >&2; exit 2; }
  onB_locked "sudo grep '^METAD_ARGS' /srv/sfsperf/metad.env; sudo sed -i 's|^METAD_ARGS=.*|METAD_ARGS=$2|' /srv/sfsperf/metad.env; sudo systemctl restart sfsperf-metad; sleep 2; systemctl is-active sfsperf-metad"
  ;;
plp)
  mode=${2:-status}
  for h in "$A" "$B"; do
    case $mode in
      on)  v="write through" ;;
      off) v="write back" ;;
      status) v="" ;;
      *) echo "usage: rig.sh plp on|off|status" >&2; exit 2 ;;
    esac
    on "$h" "for d in /sys/block/nvme*n1; do [ -z '$v' ] || echo '$v' | sudo tee \$d/queue/write_cache >/dev/null; printf '%s %s: %s\n' \$(hostname) \$(basename \$d) \"\$(cat \$d/queue/write_cache)\"; done"
  done
  ;;
*) sed -n 2,18p "$0"; exit 2 ;;
esac
