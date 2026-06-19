#!/usr/bin/env bash
# Operator-driven cleanup of state that the reconciler doesn't (yet) handle:
#   - on-disk /var/platinum/data/templates/<name>/rootfs.ext4 files whose template
#     row has been deleted from the DB (auto-purged by the deprecated-template
#     reconciler step or hard-deleted manually). The reconciler intentionally
#     does NOT rm these — the wrong delete is unrecoverable, and a misfire on
#     an active template wedges every sandbox bound to it.
#   - S3 archive/backup objects whose sandbox row is already gone but the
#     soft-delete TTL hadn't tripped yet. The 30 d reconciler purge handles
#     the steady-state case via Bun.S3Client.delete(), so this script is the
#     belt-and-braces operator tool for backfill or for environments where
#     the reconciler S3 creds aren't configured.
#
# Run from the operator's laptop:
#   infra/scripts/cleanup-orphans.sh           # dry-run (default)
#   infra/scripts/cleanup-orphans.sh --apply   # actually delete
#
# Idempotent. Re-running on an already-clean fleet is a fast no-op.

set -euo pipefail

APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn(){ printf "\033[33m! %s\033[0m\n" "$*"; }

# Resolve hosts from ~/.ssh/config (same pattern as deploy-hosts.sh).
HOSTS=()
while IFS= read -r alias; do HOSTS+=("$alias"); done < <(grep -E '^Host dnah-h[0-9]+' ~/.ssh/config 2>/dev/null | awk '{print $2}' | sort -u)
[ "${#HOSTS[@]}" -gt 0 ] || { echo "no dnah-h* hosts in ~/.ssh/config"; exit 1; }

# --- 1. orphan rootfs.ext4 files (DB row gone, file remains) ---
log "scanning each host for orphan /templates/<name>/rootfs.ext4"
LIVE_NAMES=$(ssh dnah-cp "sudo -u postgres psql -d daytonah -tAc \"SELECT DISTINCT regexp_replace(rootfs_path, '^/var/platinum/data/templates/([^/]+)/rootfs\\.ext4\$', '\\1') FROM templates WHERE state IN ('ready','building')\"" 2>/dev/null | grep -v '^$' | sort -u)
# Always keep _kernel; never an actual template.
LIVE_NAMES=$(printf "%s\n_kernel" "$LIVE_NAMES" | sort -u)
echo "$LIVE_NAMES" > /tmp/pt-live-templates.txt
echo "  $(wc -l < /tmp/pt-live-templates.txt | tr -d ' ') live template dirs to keep"

TOTAL_FREED=0
for H in "${HOSTS[@]}"; do
  echo "  --- $H ---"
  scp -q /tmp/pt-live-templates.txt "$H:/tmp/pt-live-templates.txt"
  OUTPUT=$(ssh "$H" "sudo bash -s" <<'BASH'
set -u
APPLY="${APPLY:-0}"
freed=0
count=0
for d in /var/platinum/data/templates/*/; do
  name=$(basename "$d")
  if grep -qx "$name" /tmp/pt-live-templates.txt; then continue; fi
  sz=$(du -sb "$d" 2>/dev/null | cut -f1 || echo 0)
  count=$((count + 1))
  freed=$((freed + sz))
  if [ "$APPLY" = "1" ]; then rm -rf "$d"; fi
done
echo "$count $freed"
BASH
)
  read -r count freed <<<"$OUTPUT"
  TOTAL_FREED=$((TOTAL_FREED + freed))
  if [ "$APPLY" = "1" ]; then
    ok "$H: removed $count orphan template dirs, freed $((freed / 1024 / 1024)) MB"
  else
    warn "$H: would remove $count orphan template dirs ($((freed / 1024 / 1024)) MB) — run with --apply"
  fi
done

# --- 2. orphan S3 objects (sandbox row gone, key still in S3) ---
log "checking S3 for orphan archive/backup objects"
ssh dnah-cp 'sudo bash -s' <<BASH
set -u
APPLY="$APPLY"
source /etc/platinum.env
export AWS_ACCESS_KEY_ID=\$PT_S3_ACCESS_KEY
export AWS_SECRET_ACCESS_KEY=\$PT_S3_SECRET_KEY
export AWS_DEFAULT_REGION=\$PT_S3_REGION
END=https://\$PT_S3_ENDPOINT
B=\$PT_S3_BUCKET

# List archives/ and backups/ prefixes; cross-check against live sandbox IDs.
LIVE=\$(sudo -u postgres psql -d daytonah -tAc "SELECT id FROM sandboxes" | grep ^sbx_ | sort -u)
for prefix in prod/archives/ prod/backups/; do
  aws --endpoint-url=\$END s3api list-objects-v2 --bucket \$B --prefix \$prefix --query 'Contents[].Key' --output text 2>/dev/null | tr '\\t' '\\n' | while read -r key; do
    [ -z "\$key" ] && continue
    sbx=\$(basename "\$key" .tar.zst)
    if echo "\$LIVE" | grep -qx "\$sbx"; then continue; fi
    if [ "\$APPLY" = "1" ]; then
      aws --endpoint-url=\$END s3 rm s3://\$B/"\$key" >/dev/null 2>&1
      echo "  rm s3://\$B/\$key"
    else
      echo "  would rm s3://\$B/\$key"
    fi
  done
done
BASH

if [ "$APPLY" = "1" ]; then
  ok "applied — total $((TOTAL_FREED / 1024 / 1024)) MB freed on hosts; S3 deletions logged above"
  log "running fstrim to release loopback blocks"
  for H in "${HOSTS[@]}"; do
    ssh "$H" 'sudo fstrim /var/platinum/data 2>&1' | head -1
  done
else
  warn "dry-run complete. Re-run with --apply to actually delete."
fi
