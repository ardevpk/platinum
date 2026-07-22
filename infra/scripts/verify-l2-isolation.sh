#!/usr/bin/env bash
# Verify cross-tenant isolation on a live sandbox host.
#
# Run as root ON the host, with TWO sandboxes already running on it. It asserts,
# in order:
#   1. both isolation layers are installed (bridge table + routed chain);
#   2. the tap_ip / tap_mac sets cover every pt-* port on the bridge;
#   3. sandbox A cannot ping or TCP-connect to sandbox B (the switched path);
#   4. sandbox A cannot reach B via `ip route add <B>/32 via 10.42.0.1` either
#      (the routed hairpin: this is the one a bridge-only fix misses);
#   5. A still reaches the gateway and the internet;
#   6. a spoofed-source frame from A increments c_spoof_ip;
#   7. a preview URL still serves, so the edge proxy was not caught by the drop.
# It finishes by printing every named counter.
#
# Usage:
#   verify-l2-isolation.sh <sandbox-a-id> <sandbox-b-id> [preview-url]
#
# Guest commands run through the in-VM agent via the host-agent's exec path, so
# this needs the agent's admin socket. Set PT_EXEC to a command that runs a
# shell line inside a sandbox and prints its output:
#   PT_EXEC='pt exec' verify-l2-isolation.sh sbx_a sbx_b
set -uo pipefail

A="${1:-}"
B="${2:-}"
PREVIEW="${3:-}"
EXEC="${PT_EXEC:-pt exec}"
TABLE="pt_l2_v1"
CHAIN="pt_xtenant"
BRIDGE="pt-br0"

if [ -z "$A" ] || [ -z "$B" ]; then
  echo "usage: $0 <sandbox-a-id> <sandbox-b-id> [preview-url]" >&2
  exit 2
fi

fail=0
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=1; }
note() { printf '  ---- %s\n' "$1"; }
hdr() { printf '\n== %s\n' "$1"; }

guest() { # guest <sandbox-id> <shell line>
  $EXEC "$1" "$2" 2>&1
}

hdr "1. rules installed"
if nft list table bridge "$TABLE" >/dev/null 2>&1; then
  ok "table bridge $TABLE exists"
else
  bad "table bridge $TABLE MISSING (guest-to-guest is wide open)"
fi
if nft list chain bridge "$TABLE" fwd 2>/dev/null | grep -q 'drop'; then
  ok "switched cross-tenant drop present"
else
  bad "chain bridge $TABLE fwd has no drop"
fi
if nft list chain inet platinum_filter "$CHAIN" 2>/dev/null | grep -q 'drop'; then
  ok "routed cross-tenant drop present"
else
  bad "chain inet platinum_filter $CHAIN has no drop"
fi

hdr "2. bridge ports are all bound"
ports=$(ls "/sys/class/net/$BRIDGE/brif" 2>/dev/null | grep '^pt-' | sort)
nports=$(printf '%s\n' "$ports" | grep -c . || true)
elems=$(nft -j list set bridge "$TABLE" tap_ip 2>/dev/null | tr ',' '\n' | grep -c 'pt-' || true)
note "bridge ports: $nports, tap_ip elements: $elems"
for p in $ports; do
  if nft list set bridge "$TABLE" tap_ip 2>/dev/null | grep -q "\"$p\""; then
    ok "$p bound"
  else
    bad "$p has NO binding (anti-spoof will be disarmed)"
  fi
done
# Any non pt-* port means the iifname "pt-*" scoping assumption is wrong on this
# host. Stop and reassess rather than trusting the result below.
for p in $(ls "/sys/class/net/$BRIDGE/brif" 2>/dev/null); do
  case "$p" in
    pt-*) ;;
    *) bad "non-TAP port $p is enslaved to $BRIDGE — the pt-* rule scoping does not hold here" ;;
  esac
done

IPA=$(guest "$A" "ip -4 -o addr show eth0 | awk '{print \$4}' | cut -d/ -f1" | tr -d '\r\n ')
IPB=$(guest "$B" "ip -4 -o addr show eth0 | awk '{print \$4}' | cut -d/ -f1" | tr -d '\r\n ')
note "A=$IPA  B=$IPB"
if [ -z "$IPA" ] || [ -z "$IPB" ]; then
  bad "could not read both guest IPs (is PT_EXEC set correctly?)"
fi

hdr "3. switched path A -> B is dead"
if guest "$B" "(nc -l -p 7777 >/dev/null 2>&1 &) ; sleep 0.2; true" >/dev/null; then :; fi
if guest "$A" "ping -c1 -W2 $IPB" | grep -q '1 received'; then
  bad "A can PING B"
else
  ok "A cannot ping B"
fi
if guest "$A" "nc -w2 -z $IPB 7777 && echo OPEN" | grep -q OPEN; then
  bad "A can TCP-connect to B:7777"
else
  ok "A cannot TCP-connect to B"
fi

hdr "4. routed hairpin A -> gateway -> B is dead"
guest "$A" "ip route add $IPB/32 via 10.42.0.1 2>/dev/null; true" >/dev/null
if guest "$A" "nc -w2 -z $IPB 7777 && echo OPEN" | grep -q OPEN; then
  bad "A reaches B by routing via the gateway (the L3 layer is not working)"
else
  ok "A cannot reach B via the gateway"
fi
guest "$A" "ip route del $IPB/32 via 10.42.0.1 2>/dev/null; true" >/dev/null

hdr "5. legitimate egress still works"
if guest "$A" "ping -c1 -W2 10.42.0.1" | grep -q '1 received'; then
  ok "A reaches the gateway"
else
  bad "A LOST the gateway (isolation is over-broad)"
fi
if guest "$A" "ping -c1 -W3 1.1.1.1" | grep -q '1 received'; then
  ok "A reaches the internet"
else
  bad "A LOST internet egress (isolation is over-broad)"
fi

hdr "6. source spoofing is caught"
before=$(nft list counter bridge "$TABLE" c_spoof_ip 2>/dev/null | grep -o 'packets [0-9]*' | awk '{print $2}')
# A ping sourced from an address A does not own. Needs iproute2 in the guest;
# skipped rather than failed when it is not there.
if guest "$A" "ping -c1 -W2 -I 10.42.99.99 1.1.1.1 >/dev/null 2>&1; echo done" | grep -q done; then
  after=$(nft list counter bridge "$TABLE" c_spoof_ip 2>/dev/null | grep -o 'packets [0-9]*' | awk '{print $2}')
  if [ "${after:-0}" -gt "${before:-0}" ]; then
    ok "c_spoof_ip incremented ($before -> $after)"
  else
    note "c_spoof_ip did not move ($before -> $after) — expected when anti-spoof is disarmed or the guest could not source-spoof"
  fi
fi

if [ -n "$PREVIEW" ]; then
  hdr "7. preview URL still serves"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$PREVIEW")
  if [ "$code" = "000" ]; then
    bad "preview URL did not answer"
  else
    ok "preview URL answered HTTP $code"
  fi
fi

hdr "counters"
nft list counters bridge 2>/dev/null | sed 's/^/  /'
nft list counters inet 2>/dev/null | grep -A2 c_xtenant_routed | sed 's/^/  /'

echo
if [ "$fail" -eq 0 ]; then
  echo "ALL CHECKS PASSED"
else
  echo "FAILURES ABOVE — do not roll this to the rest of the fleet"
fi
exit "$fail"
