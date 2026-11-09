#!/usr/bin/env bash
# prod-snapshot-refresh.sh — keep the bench CP's copy of prod's boot path equal to prod.
#
# The release gate and the PR worker run on the bench, which holds no prod credential. They roll the
# lane with prod's Cloud Hypervisor, guest vmlinux, PT_GUEST_* boot env and parity config from
# /var/lib/lane-roll-cache/prod. Until 2026-11-09 only a laptop-driven roll refreshed that snapshot, so
# a prod change made while the laptop slept would have been gated against the old CH. This script runs
# where the prod key lives (the Mac watcher, before each bench gate and hourly). It reads prod's hashes
# first and moves a binary only when it changed. All prod access is reads (sha256sum, cat, a READ ONLY
# transaction).
#
#   prod-snapshot-refresh.sh            refresh what changed; prints "unchanged" or what it updated
#   prod-snapshot-refresh.sh --check    compare only; exit 1 when the snapshot differs from prod
set -euo pipefail
CHECK=0; [ "${1:-}" = --check ] && CHECK=1
BENCH=${BENCH:-root@78.232.61.137}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
PROD_KEY=${PROD_KEY:-$HOME/.ssh/platinum_prod_ed25519}
PROD_CP=${PROD_CP:-ubuntu@51.158.243.127}
PROD_CH_HOST=${PROD_CH_HOST:-ubuntu@51.158.248.121}
S=${SNAP_DIR:-/var/lib/lane-roll-cache/prod}   # SNAP_DIR: a scratch copy, for tests
CACHE=/var/lib/lane-roll-cache
SSHO=(-o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 -o ServerAliveInterval=15)
bench() { ssh -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH" "$@"; }
prod() { ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" "$@"; }
hex64() { [[ $1 =~ ^[0-9a-f]{64}$ ]]; }
TMP=$(mktemp -d "${TMPDIR:-/tmp}/prod-snap.XXXXXX"); trap 'rm -rf "$TMP"' EXIT

# Prod, by hash and text.
facts=$(prod 'sha256sum /usr/local/bin/cloud-hypervisor | cut -c1-64
  sudo -n sha256sum /var/platinum/data/templates/_kernel/vmlinux | cut -c1-64
  sudo -n grep -hE "^(PT_GUEST_[A-Z_]+|PT_TEMPLATE_COMPACTION|PT_LIVE_RESIZE[A-Z_]*)=" /etc/platinum/host.env')
ch=$(sed -n 1p <<< "$facts"); vm=$(sed -n 2p <<< "$facts")
hex64 "$ch" || { echo "cannot read prod's CH hash (got '$ch')" >&2; exit 2; }
hex64 "$vm" || { echo "cannot read prod's guest vmlinux hash (got '$vm')" >&2; exit 2; }
sed -n '3,$p' <<< "$facts" > "$TMP/boot.env"
ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CP" \
  'sudo -n bash -c "set -a; . /etc/platinum.env; set +a; psql \"\$DATABASE_URL\" -X -q -At -v ON_ERROR_STOP=1"' \
  > "$TMP/prod-config.tsv" <<'SQL'
BEGIN READ ONLY;
SELECT key || E'\t' || value::text FROM app_config
 WHERE (key LIKE 'limits.%' OR key LIKE 'placement.%' OR key LIKE 'overcommit.%'
        OR key LIKE 'create.%' OR key LIKE 'backup.%'
        OR key IN ('flags.vol_root_volume_enabled'))
   AND key NOT IN ('limits.org_overrides', 'placement.regions')
 ORDER BY key;
ROLLBACK;
SQL
[ -s "$TMP/prod-config.tsv" ] || { echo "prod config read returned nothing" >&2; exit 2; }

# The bench's snapshot, by hash.
have=$(bench "cut -c1-64 $S/ch.sha256 2>/dev/null; sha256sum $S/vmlinux 2>/dev/null | cut -c1-64; sha256sum $S/boot.env 2>/dev/null | cut -c1-64; sha256sum $S/prod-config.tsv 2>/dev/null | cut -c1-64" || true)
h() { shasum -a 256 "$1" 2>/dev/null | cut -c1-64 || sha256sum "$1" | cut -c1-64; }
changed=()
[ "$(sed -n 1p <<< "$have")" = "$ch" ] || changed+=(cloud-hypervisor)
[ "$(sed -n 2p <<< "$have")" = "$vm" ] || changed+=(vmlinux)
[ "$(sed -n 3p <<< "$have")" = "$(h "$TMP/boot.env")" ] || changed+=(boot.env)
[ "$(sed -n 4p <<< "$have")" = "$(h "$TMP/prod-config.tsv")" ] || changed+=(prod-config.tsv)
if [ ${#changed[@]} -eq 0 ]; then echo "prod snapshot unchanged (CH ${ch:0:12}, vmlinux ${vm:0:12})"; exit 0; fi
[ "$CHECK" = 0 ] || { echo "prod snapshot differs from prod: ${changed[*]}"; exit 1; }

# A binary goes up once, into the bench's content cache (the same one lane-roll.sh uses), then is copied.
put_bin() { # <name> <sha256> <prod path, read with sudo>
  local name=$1 want=$2 path=$3
  if ! bench "test -s $CACHE/$want"; then
    prod "sudo -n cat $path" > "$TMP/$name"
    [ "$(h "$TMP/$name")" = "$want" ] || { echo "$name changed while it was read" >&2; exit 2; }
    scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$TMP/$name" "$BENCH:$CACHE/$want.part"
    bench "echo '$want  $CACHE/$want.part' | sha256sum -c --quiet && mv $CACHE/$want.part $CACHE/$want" \
      || { echo "$name arrived damaged" >&2; exit 2; }
  fi
  bench "install -m 755 $CACHE/$want $S/$name.new && mv $S/$name.new $S/$name"
}
bench "install -d -m 700 $CACHE $S"
for c in "${changed[@]}"; do
  case "$c" in
    cloud-hypervisor) put_bin cloud-hypervisor "$ch" /usr/local/bin/cloud-hypervisor
                      bench "echo $ch > $S/ch.sha256.new && mv $S/ch.sha256.new $S/ch.sha256" ;;
    vmlinux) put_bin vmlinux "$vm" /var/platinum/data/templates/_kernel/vmlinux ;;
    boot.env|prod-config.tsv) bench "cat > $S/$c.new && mv $S/$c.new $S/$c" < "$TMP/$c" ;;
  esac
done
bench "date -u +%FT%TZ > $S/taken_at"
echo "prod snapshot updated: ${changed[*]} (CH ${ch:0:12}, vmlinux ${vm:0:12})"
