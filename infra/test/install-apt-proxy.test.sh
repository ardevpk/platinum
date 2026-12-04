#!/usr/bin/env bash
# The apt proxy's host pieces, without apt-cacher-ng: the input rule
# (install-apt-proxy.sh --firewall against a fake nft), the settings it
# installs, and install-runner-cache.sh's opt-in.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-apt-proxy.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# ─── firewall ────────────────────────────────────────────────────────────────
mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
[ -f "$state" ] || exit 1
case "$*" in
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i.bak "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"
export PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain"
printf 'tcp dport { 22, 80, 443 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"
rule='iifname pt-br0 ip saddr 10.42.0.0/16 tcp dport 3142 ct state new accept comment "pt-apt-proxy"'

"$SCRIPT" --firewall >/dev/null
head -1 "$PT_FAKE_CHAIN" | grep -Fq "$rule" || fail "rule not first: $(cat "$PT_FAKE_CHAIN")"
before="$(cat "$PT_FAKE_CHAIN")"
"$SCRIPT" --firewall >/dev/null
[ "$before" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "second run changed the chain"
PT_APT_PROXY_PORT=3143 "$SCRIPT" --firewall >/dev/null
grep -Fq 'tcp dport 3143 ct state new accept comment "pt-apt-proxy"' "$PT_FAKE_CHAIN" || fail "new port not live"
[ "$(grep -c pt-apt-proxy "$PT_FAKE_CHAIN")" = 1 ] || fail "duplicate rules"
rm -f "$PT_FAKE_CHAIN"
"$SCRIPT" --firewall | grep -q 'nothing to open' || fail "missing chain not tolerated"
if PT_APT_PROXY_PORT='3142; reboot' "$SCRIPT" --firewall 2>/dev/null; then fail "accepted a bad port"; fi

# ─── settings ────────────────────────────────────────────────────────────────
conf="$("$SCRIPT" --print-config)"
grep -qx 'BindAddress: 10.42.0.1' <<<"$conf" || fail "not on the bridge"
grep -qx 'Port: 3142' <<<"$conf" || fail "port"
grep -qx 'CacheDir: /var/platinum/data/apt-cacher-ng' <<<"$conf" || fail "cache not on the data disk"
grep -qx 'ForceManaged: 1' <<<"$conf" || fail "serves arbitrary URLs"
grep -qx 'PassThroughPattern: ^\$' <<<"$conf" || fail "CONNECT tunnels not closed"
grep -q '^Remap-ubusec: security.ubuntu.com/ubuntu' <<<"$conf" || fail "security.ubuntu.com refused under ForceManaged"

# ─── install-runner-cache.sh opt-in ─────────────────────────────────────────
rc="$ROOT/infra/scripts/install-runner-cache.sh"
grep -q '\[ "${PT_APT_PROXY:-0}" = 1 \] || return 0' "$rc" || fail "apt proxy not opt-in"
grep -q 'infra/scripts/install-apt-proxy.sh"' "$rc" || fail "runner cache install does not run the apt proxy install"

echo "install-apt-proxy: ok"
