#!/usr/bin/env bash
# LIVE substitution proof. Boots a real VM, binds a real secret, and checks the
# ORIGIN's own log for the plaintext — an echo service cannot prove this, because
# response scrubbing rewrites the value back before the guest sees it.
set -uo pipefail
API=http://localhost:3007
TOK=$(grep -E '^ADMIN_TOKEN=' /Users/allenabraham999/platinum/apps/api/.env | cut -d= -f2-)
H=(-H "Authorization: Bearer $TOK" -H 'Content-Type: application/json')
HOSTSSH=(ssh -i "$HOME/.ssh/id_ed25519" ubuntu@100.85.91.114)
ORIGIN=e2e-origin.pt-test
CANARY="Bearer pt-live-CANARY-$(date +%s)"
P=0 F=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; P=$((P+1)); }
no(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; [ -n "${2:-}" ] && printf '        %s\n' "$2"; F=$((F+1)); }
H1(){ printf '\n═══ %s\n' "$1"; }

H1 "boot a real VM"
SBX=$(curl -s "${H[@]}" -X POST $API/v1/sandboxes -d '{"template":"pt-base","ram_mb":1024,"cpu":1,"wait":true,"timeout_seconds":180}' | jq -r '.id // empty')
[ -n "$SBX" ] || { no "could not create sandbox"; exit 1; }
ok "sandbox $SBX running"

H1 "secret"
SID=$(curl -s "${H[@]}" -X POST $API/v1/secrets -d "{\"name\":\"live-$(date +%s)\",\"value\":\"$CANARY\",\"allow\":[\"$ORIGIN\"],\"headers\":[\"Authorization\"]}" | jq -r '.id // empty')
[ -n "$SID" ] || { no "could not create secret"; exit 1; }
ok "secret $SID"

H1 "bind on an OPEN policy must be refused, with a reason"
BODY=$(curl -s -o /tmp/b1 -w '%{http_code}' "${H[@]}" -X POST $API/v1/secrets/bindings \
  -d "{\"sandbox_id\":\"$SBX\",\"secret\":\"$SID\",\"env_name\":\"LIVE_TOKEN\"}")
MSG=$(jq -r '.error // ""' /tmp/b1 2>/dev/null)
if [ "$BODY" = "409" ]; then
  ok "refused 409: $MSG"
  echo "$MSG" | grep -qiE "deny|domain|proxy|polic" && ok "message names what is missing" || no "message is not actionable" "$MSG"
else
  no "expected 409, got $BODY" "$(head -c 200 /tmp/b1)"
fi

H1 "lock the policy down, then bind"
curl -s -o /dev/null "${H[@]}" -X POST "$API/v1/sandboxes/$SBX/network" \
  -d "{\"network\":{\"deny_out\":[\"0.0.0.0/0\"],\"allow_out\":[\"$ORIGIN\"]}}"
B2=$(curl -s -o /tmp/b2 -w '%{http_code}' "${H[@]}" -X POST $API/v1/secrets/bindings \
  -d "{\"sandbox_id\":\"$SBX\",\"secret\":\"$SID\",\"env_name\":\"LIVE_TOKEN\"}")
[ "$B2" = "200" ] || [ "$B2" = "201" ] && ok "bind accepted ($B2)" || { no "bind failed ($B2)" "$(head -c 250 /tmp/b2)"; }

H1 "the CP wrote the transform rule itself (the caller cannot: no placeholder is ever returned)"
POL=$(curl -s "${H[@]}" "$API/v1/sandboxes/$SBX/network")
echo "$POL" | jq -e --arg h "$ORIGIN" '.rules[$h][0].transform.headers | keys | any(ascii_downcase=="authorization")' >/dev/null 2>&1 \
  && ok "rule present for $ORIGIN carrying Authorization" || no "no transform rule written" "$(echo "$POL" | head -c 250)"
echo "$POL" | jq -e '.proxy == true' >/dev/null 2>&1 && ok "proxy armed" || no "proxy not armed"
PH=$(echo "$POL" | jq -r --arg h "$ORIGIN" '.rules[$h][0].transform.headers | to_entries[0].value' 2>/dev/null)
case "$PH" in pt_secret_*) ok "rule carries an opaque placeholder, not the value";; *) no "rule value is not a placeholder" "$PH";; esac
echo "$POL" | grep -qF "$CANARY" && no "PLAINTEXT IN THE POLICY READ-BACK" || ok "policy read-back carries no plaintext"

H1 "wait for the host to arm the lease"
for i in $(seq 1 30); do
  "${HOSTSSH[@]}" 'sudo journalctl -u platinum-host-agent --since "3 min ago" --no-pager 2>/dev/null | grep -q "armed .*'"$SBX"'\|lease armed"' && break
  sleep 2
done
"${HOSTSSH[@]}" 'sudo journalctl -u platinum-host-agent --since "4 min ago" --no-pager | grep -iE "secret|lease" | tail -5'

H1 "guest makes a plain HTTPS request — the proxy adds the header"
"${HOSTSSH[@]}" 'sudo truncate -s0 /tmp/pt-e2e-origin/received.log'
GUEST=$(curl -s "${H[@]}" -X POST "$API/v1/sandboxes/$SBX/exec" \
  -d "{\"cmd\":\"echo '51.159.203.248 $ORIGIN' >> /etc/hosts; wget -q -O- -T 12 https://$ORIGIN/ 2>&1 | head -3; echo rc=\$?\"}")
echo "  guest saw: $(echo "$GUEST" | jq -r '.result.stdout // .result.stderr // .' 2>/dev/null | tr '\n' ' ' | head -c 160)"

H1 "THE PROOF — what did the origin actually receive?"
RECV=$("${HOSTSSH[@]}" 'sudo cat /tmp/pt-e2e-origin/received.log 2>/dev/null')
if [ -z "$RECV" ]; then
  no "origin logged NOTHING — the request never arrived, so substitution is unproven"
else
  echo "  origin logged: $(echo "$RECV" | sed -E 's/(CANARY-[0-9]{4})[0-9]*/\1…/' | head -3)"
  echo "$RECV" | grep -qF "$CANARY" && ok "ORIGIN RECEIVED THE REAL CREDENTIAL — substitution proven end to end" \
    || no "origin did not receive the credential"
  echo "$RECV" | grep -q "pt_secret_" && no "origin received the PLACEHOLDER — substitution did not happen" \
    || ok "origin did not receive a placeholder"
fi

H1 "the guest must never see the value"
echo "$GUEST" | grep -qF "$CANARY" && no "GUEST SAW THE PLAINTEXT" || ok "guest response carries no plaintext"
ENVOUT=$(curl -s "${H[@]}" -X POST "$API/v1/sandboxes/$SBX/exec" -d '{"cmd":"env; cat /etc/pt-env 2>/dev/null"}')
echo "$ENVOUT" | grep -qF "$CANARY" && no "PLAINTEXT IN GUEST ENV" || ok "guest env carries no plaintext"
echo "$ENVOUT" | grep -q "pt_secret_" && no "placeholder leaked into guest env (transform-only must not)" || ok "guest env carries no placeholder either"

H1 "cleanup"
curl -s -o /dev/null "${H[@]}" -X DELETE "$API/v1/secrets/$SID"
curl -s -o /dev/null "${H[@]}" -X DELETE "$API/v1/sandboxes/$SBX"
ok "torn down"

printf '\n==== %d passed, %d failed ====\n' "$P" "$F"
[ "$F" -eq 0 ] || exit 1
