#!/usr/bin/env bash

# Promote one existing host from anti-spoof audit mode to enforcement.
# The edit is fail-closed: every accumulated spoof counter must exist and be 0.

set -euo pipefail

HOST_ENV_FILE="${PT_HOST_ENV_FILE:-/etc/platinum/host.env}"
NFT_BIN="${PT_NFT_BIN:-nft}"
MODPROBE_BIN="${PT_MODPROBE_BIN:-modprobe}"

fail() {
  printf 'secret-carrier promotion refused: %s\n' "$*" >&2
  exit 1
}

[ -f "$HOST_ENV_FILE" ] || fail "$HOST_ENV_FILE does not exist"
[ -r "$HOST_ENV_FILE" ] || fail "$HOST_ENV_FILE is not readable"
[ -w "$HOST_ENV_FILE" ] || fail "$HOST_ENV_FILE is not writable"

configured_mode="$(awk -F= '$1 == "PT_L2_ISOLATION" { print $2; exit }' "$HOST_ENV_FILE")"
case "$configured_mode" in
  enforce)
    printf 'secret-carrier promotion: already enforcing\n'
    exit 0
    ;;
  ''|audit) ;;
  *) fail "PT_L2_ISOLATION has unsupported value '$configured_mode'" ;;
esac

for counter in c_spoof_ip c_spoof_arp c_spoof_mac; do
  if ! counter_output="$($NFT_BIN list counter bridge pt_l2_v1 "$counter" 2>&1)"; then
    # Some host kernels do not autoload NETLINK_NETFILTER for a read-only nft
    # command. Load the same modules the host agent needs, then retry once. A
    # missing module still fails closed on the second read.
    "$MODPROBE_BIN" nfnetlink >/dev/null 2>&1 || true
    "$MODPROBE_BIN" nf_tables >/dev/null 2>&1 || true
    "$MODPROBE_BIN" nf_tables_bridge >/dev/null 2>&1 || true
    if ! retry_output="$($NFT_BIN list counter bridge pt_l2_v1 "$counter" 2>&1)"; then
      fail "cannot read $counter after loading netfilter modules: $retry_output (initial error: $counter_output)"
    fi
    counter_output="$retry_output"
  fi
  packets="$(printf '%s\n' "$counter_output" | awk '{ for (i = 1; i <= NF; i++) if ($i == "packets") { print $(i + 1); exit } }')"
  case "$packets" in
    ''|*[!0-9]*) fail "$counter did not report a numeric packet count" ;;
  esac
  [ "$packets" -eq 0 ] || fail "$counter recorded $packets packet(s); investigate the sending guest before enforcement"
done

next_env="$(mktemp)"
trap 'rm -f "$next_env"' EXIT
awk '
  BEGIN { replaced = 0 }
  /^PT_L2_ISOLATION=/ {
    if (!replaced) print "PT_L2_ISOLATION=enforce"
    replaced = 1
    next
  }
  { print }
  END { if (!replaced) print "PT_L2_ISOLATION=enforce" }
' "$HOST_ENV_FILE" > "$next_env"
cat "$next_env" > "$HOST_ENV_FILE"

printf 'secret-carrier promotion: audit counters are zero; PT_L2_ISOLATION=enforce\n'
