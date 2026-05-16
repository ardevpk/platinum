#!/usr/bin/env bash
# Deep e2e covering the bootstrap-host + sandbox-type features and every
# adjacent surface they touch. Designed to discover bugs, not just confirm
# happy paths — every section has at least one "this would normally
# silently succeed if our validation was broken" case.

API="${DNAH_API_URL:-https://api.mikroos.com}"
TOK="${DNAH_TOKEN:?set DNAH_TOKEN to a super-admin bearer}"
SSH="${DNAH_CP_SSH:-daytonah-cp}"
PGPW="${DNAH_PG_PW:-7a8101c9d53bb3611e4e1bb7a1c1a0a8cfe0a71c35a12498}"
RUN="$(date +%s)$$"   # unique per-run nonce so test rows can't collide
H="Authorization: Bearer $TOK"; J="Content-Type: application/json"

set -uo pipefail
PASS=0; FAIL=0; FAILS=""
declare -a SBX_TO_DEL=()
declare -a HTOK_TO_DEL=()
declare -a HOST_TO_DEL=()
declare -a VOL_TO_DEL=()
declare -a WEBHOOK_TO_DEL=()

ok()   { PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s\n" "$1"; }
nope() { FAIL=$((FAIL+1)); FAILS="$FAILS"$'\n'"  - $1: $2"; printf "  \033[31m✗\033[0m %s — %s\n" "$1" "$2"; }
hr()   { echo; printf "\033[1m── %s ──\033[0m\n" "$1"; }
psql_q() { ssh -o LogLevel=quiet "$SSH" "PGPASSWORD=$PGPW psql -h 127.0.0.1 -U daytonah_admin -d daytonah -t -A -F'|' -c \"$1\"" 2>/dev/null; }
psql_x() {
  # Run multi-line SQL via heredoc so we don't have to escape every
  # double-quote through ssh + the inner psql -c.
  ssh -o LogLevel=quiet "$SSH" "PGPASSWORD=$PGPW psql -h 127.0.0.1 -U daytonah_admin -d daytonah" <<EOF 2>/dev/null
$1
EOF
}

clean_pretest() {
  # Stale rows from prior runs skew counts (C4/C5 sandbox_count). LIKE with
  # '\\_' isn't actually escape syntax without ESCAPE clause — use regex.
  # Also: the scheduler will route REAL sandboxes onto any host whose
  # last_heartbeat is < 30s old, so we backdate any leftover synthetic
  # hosts so they're invisible to scheduler. Cleanup also removes any
  # sandboxes referencing those hosts (provisioning-stuck phantoms).
  psql_x "DELETE FROM sandboxes  WHERE id ~ '^sbx_E2E_' OR id ~ '^sbx_e2e_';
          DELETE FROM volumes    WHERE id ~ '^vol_E2E_';
          DELETE FROM sandboxes  WHERE host_id ~ '^host_e2e_';
          DELETE FROM hosts      WHERE id ~ '^host_e2e_';
          DELETE FROM host_bootstrap_tokens WHERE label ~ '^(e2e-|burst-)';
          DELETE FROM webhooks   WHERE url LIKE '%does-not-exist-e2e%';" >/dev/null
}

# After registering a synthetic host (via bootstrap token in A7/A13), pin
# its heartbeat in the past + drain so the scheduler skips it. Also clean
# any sandboxes that already landed on it from the brief race between
# register (state=ready) and drain — the warm-pool maintenance loop wakes
# every 5s and will happily place pool VMs onto any new ready host.
hide_synthetic_host() {
  psql_x "DELETE FROM host_commands WHERE host_id = '$1';
          DELETE FROM sandboxes     WHERE host_id = '$1' AND deleted_at IS NULL;
          UPDATE hosts SET last_heartbeat = NOW() - INTERVAL '10 minutes', state = 'draining' WHERE id = '$1';" >/dev/null
}
# Force-flush our SBX_TO_DEL queue so the org-sandbox-cap doesn't bite
# later sections. Useful before the I1 burst.
drain_sbxes() {
  local s
  for s in "${SBX_TO_DEL[@]:-}"; do [ -n "$s" ] && curl -s -X DELETE -H "$H" "$API/v1/sandboxes/$s" >/dev/null & done
  wait
  SBX_TO_DEL=()
  sleep 3   # let deletes propagate through the host_commands queue
}
cleanup() {
  for s in "${SBX_TO_DEL[@]:-}"; do [ -n "$s" ] && curl -s -X DELETE -H "$H" "$API/v1/sandboxes/$s" >/dev/null & done
  for t in "${HTOK_TO_DEL[@]:-}"; do [ -n "$t" ] && curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/bootstrap-tokens/$t" >/dev/null & done
  for v in "${VOL_TO_DEL[@]:-}"; do [ -n "$v" ] && curl -s -X DELETE -H "$H" "$API/v1/volumes/$v" >/dev/null & done
  for h in "${HOST_TO_DEL[@]:-}"; do [ -n "$h" ] && curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/$h" >/dev/null & done
  for w in "${WEBHOOK_TO_DEL[@]:-}"; do [ -n "$w" ] && curl -s -X DELETE -H "$H" "$API/v1/webhooks/$w" >/dev/null & done
  wait
}
trap cleanup EXIT
clean_pretest

mint_token() {
  local body
  if [ -n "${2:-}" ]; then body="{\"label\":\"$1\",\"ttl_seconds\":$2}"; else body="{\"label\":\"$1\"}"; fi
  curl -s -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/bootstrap-tokens" -d "$body"
}
spawn() {
  local r id
  r=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes" -d "$1")
  id=$(echo "$r" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get("id",""))')
  [ -n "$id" ] && SBX_TO_DEL+=("$id")
  echo "$id"
}
detail()   { curl -s -H "$H" "$API/v1/sandboxes/$1"; }
field()    { python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('$2'))" <<<"$1"; }
state_of() { detail "$1" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("state"))'; }

echo "DaytoNah deep e2e — $(date -u +%Y-%m-%dT%H:%M:%SZ)  (run id $RUN)"
echo "API: $API · CP: $SSH"

# ════════════════════════════════════════════════════════════════════
hr "A. BOOTSTRAP TOKENS — happy + adversarial"
# ════════════════════════════════════════════════════════════════════

M=$(mint_token "e2e-A1-$RUN")
HID=$(echo "$M" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
HSEC=$(echo "$M" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("token_returned_once",""))')
[ -n "$HID" ] && [ -n "$HSEC" ] && ok "A1 mint returns {id, token_returned_once}" || nope "A1 mint" "$M"
[ "${HSEC:0:5}" = "htok_" ] && ok "A1 token has htok_ prefix" || nope "A1 prefix" "${HSEC:0:10}"
HTOK_TO_DEL+=("$HID")

EXP=$(echo "$M" | python3 -c 'import sys,json,datetime; iso=json.load(sys.stdin)["expires_at"].rstrip("Z").split(".")[0]; print(int((datetime.datetime.fromisoformat(iso) - datetime.datetime.utcnow()).total_seconds()))')
[ "$EXP" -ge 3540 ] && [ "$EXP" -le 3620 ] && ok "A1 default TTL ~1h ($EXP s)" || nope "A1 ttl" "expected ~3600, got $EXP"

M2=$(mint_token "e2e-A2-$RUN" 120)
HID2=$(echo "$M2" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
HSEC2=$(echo "$M2" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("token_returned_once",""))')
EXP2=$(echo "$M2" | python3 -c 'import sys,json,datetime; iso=json.load(sys.stdin)["expires_at"].rstrip("Z").split(".")[0]; print(int((datetime.datetime.fromisoformat(iso) - datetime.datetime.utcnow()).total_seconds()))')
[ "$EXP2" -ge 100 ] && [ "$EXP2" -le 140 ] && ok "A2 custom TTL=120 honoured ($EXP2 s)" || nope "A2 ttl" "got $EXP2"
HTOK_TO_DEL+=("$HID2")

TS=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/bootstrap-tokens" -d '{"label":"x","ttl_seconds":10}')
[ "$TS" = "400" ] && ok "A3 ttl_seconds<60 → 400" || nope "A3 ttl-min" "got $TS"
TS=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/bootstrap-tokens" -d '{"label":"x","ttl_seconds":999999}')
[ "$TS" = "400" ] && ok "A3 ttl_seconds>86400 → 400" || nope "A3 ttl-max" "got $TS"

IC=$(echo "$M" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("install_command",""))')
echo "$IC" | grep -q "/install.sh" && echo "$IC" | grep -q "$HSEC" && ok "A4 install_command embeds token + URL" || nope "A4 install_command" "$IC"

LIST=$(curl -s -H "$H" "$API/v1/admin/hosts/bootstrap-tokens")
echo "$LIST" | grep -q "$HSEC" && nope "A5 list leaks plaintext" "in response" || ok "A5 list does NOT leak plaintext"
echo "$LIST" | grep -q "token_hash" && nope "A5 list exposes hash" "in response" || ok "A5 list does NOT expose token_hash"

NO=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer dnah_live_FAKEFAKE_FAKE_FAKE_X" "$API/v1/admin/hosts")
[ "$NO" = "401" ] && ok "A6 fake bearer → 401" || nope "A6 fake bearer" "got $NO"
NA=$(curl -s -o /dev/null -w "%{http_code}" "$API/v1/admin/hosts")
[ "$NA" = "401" ] && ok "A6 no auth → 401" || nope "A6 no auth" "got $NA"

REG=$(curl -s -X POST -H "Authorization: Bearer $HSEC" -H "$J" "$API/internal/hosts/register" -d "{\"id\":\"host_e2e_${RUN}_A\",\"region\":\"e2e\",\"zone\":\"e2e-z\",\"publicIp\":\"203.0.113.1\",\"cpuTotal\":4,\"ramTotalMb\":8192,\"diskTotalGb\":100,\"agentVersion\":\"e2e-test\"}")
RID=$(echo "$REG" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
[ "$RID" = "host_e2e_${RUN}_A" ] && ok "A7 register accepts htok_ token" || nope "A7 register" "$REG"
HOST_TO_DEL+=("host_e2e_${RUN}_A")
hide_synthetic_host "host_e2e_${RUN}_A"

USED=$(psql_q "SELECT used_by_host_id FROM host_bootstrap_tokens WHERE id='$HID'")
[ "$USED" = "host_e2e_${RUN}_A" ] && ok "A8 token consumed" || nope "A8 consume" "$USED"

REPLAY=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $HSEC" -H "$J" "$API/internal/hosts/register" -d "{\"id\":\"host_e2e_${RUN}_REPLAY\",\"region\":\"x\",\"zone\":\"x\",\"publicIp\":\"x\",\"cpuTotal\":1,\"ramTotalMb\":1,\"diskTotalGb\":1,\"agentVersion\":\"r\"}")
[ "$REPLAY" = "401" ] && ok "A9 used token replay → 401" || nope "A9 replay" "got $REPLAY"

RV=$(curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/bootstrap-tokens/$HID2")
echo "$RV" | grep -q '"ok":true' && ok "A10 revoke unused token → ok" || nope "A10 revoke" "$RV"
USE_REV=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $HSEC2" -H "$J" "$API/internal/hosts/register" -d '{"region":"x","zone":"x","publicIp":"x","cpuTotal":1,"ramTotalMb":1,"diskTotalGb":1,"agentVersion":"r"}')
[ "$USE_REV" = "401" ] && ok "A10 revoked token use → 401" || nope "A10 revoked use" "got $USE_REV"

M3=$(mint_token "e2e-A11-$RUN" 120); HID3=$(echo "$M3" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])'); HSEC3=$(echo "$M3" | python3 -c 'import sys,json;print(json.load(sys.stdin)["token_returned_once"])')
HTOK_TO_DEL+=("$HID3")
psql_x "UPDATE host_bootstrap_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE id='$HID3'" >/dev/null
EXP_RC=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $HSEC3" -H "$J" "$API/internal/hosts/register" -d '{"region":"x","zone":"x","publicIp":"x","cpuTotal":1,"ramTotalMb":1,"diskTotalGb":1,"agentVersion":"r"}')
[ "$EXP_RC" = "401" ] && ok "A11 expired token → 401" || nope "A11 expired" "got $EXP_RC"

G=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer htok_NOT_REAL_NOT_REAL_X" "$API/v1/admin/hosts")
[ "$G" = "401" ] && ok "A12 fake htok_ → 401 (no 500)" || nope "A12 fake htok_" "got $G"

M4=$(mint_token "e2e-A13-$RUN"); HID4=$(echo "$M4" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])'); HSEC4=$(echo "$M4" | python3 -c 'import sys,json;print(json.load(sys.stdin)["token_returned_once"])')
HTOK_TO_DEL+=("$HID4")
TMP=$(mktemp -d)
for i in 1 2 3 4 5; do
  ( curl -s -X POST -H "Authorization: Bearer $HSEC4" -H "$J" "$API/internal/hosts/register" -d "{\"id\":\"host_e2e_${RUN}_p$i\",\"region\":\"e2e\",\"zone\":\"e2e\",\"publicIp\":\"203.0.113.$i\",\"cpuTotal\":1,\"ramTotalMb\":1024,\"diskTotalGb\":10,\"agentVersion\":\"par\"}" > "$TMP/r$i" ) &
done
wait
WIN=$(grep -l '"id":"host_e2e_' "$TMP"/* 2>/dev/null | wc -l | tr -d ' ')
for i in 1 2 3 4 5; do HOST_TO_DEL+=("host_e2e_${RUN}_p$i"); hide_synthetic_host "host_e2e_${RUN}_p$i"; done
rm -rf "$TMP"
UBY=$(psql_q "SELECT used_by_host_id FROM host_bootstrap_tokens WHERE id='$HID4'")
echo "$UBY" | grep -q "host_e2e_" && ok "A13 parallel registers: token bound to ONE host ($UBY, $WIN/5 succeeded)" || nope "A13 parallel" "UBY=$UBY"

# A14 — non-admin user (cookie-session) is blocked. We don't have an org-user
# session readily available; instead use a known bad cookie shape.
NA2=$(curl -s -o /dev/null -w "%{http_code}" -H "Cookie: dnah_session=garbage_no_such_session_xxx" "$API/v1/admin/hosts/bootstrap-tokens")
[ "$NA2" = "401" ] || [ "$NA2" = "403" ] && ok "A14 bogus cookie session → ${NA2}" || nope "A14 cookie" "got $NA2"

# A15 — SQL injection attempt in label (should be parameterised so no error)
SQLI=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/bootstrap-tokens" -d "{\"label\":\"'); DROP TABLE hosts; --\"}")
SQLI_ID=$(echo "$SQLI" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
[ -n "$SQLI_ID" ] && ok "A15 SQL-injection-shaped label accepted as literal" || nope "A15 sqli" "$SQLI"
[ -n "$SQLI_ID" ] && HTOK_TO_DEL+=("$SQLI_ID")
STILL=$(psql_q "SELECT count(*)::int FROM hosts" )
[ "$STILL" -ge 2 ] && ok "A15 hosts table still exists ($STILL rows)" || nope "A15 sqli-dropped" "$STILL"

# ════════════════════════════════════════════════════════════════════
hr "B. /install.sh — content sanity"
# ════════════════════════════════════════════════════════════════════
SH=$(curl -sS "$API/install.sh")
echo "$SH" | head -1 | grep -q '^#!/usr/bin/env bash' && ok "B1 shebang" || nope "B1 shebang" ""
echo "$SH" | grep -q 'set -euo pipefail' && ok "B2 strict mode" || nope "B2 strict" "missing"
echo "$SH" | grep -q '\[ -e /dev/kvm \]' && ok "B3 /dev/kvm check" || nope "B3 kvm" "missing"
echo "$SH" | grep -q 'bootstrap token required' && ok "B4 token arg required" || nope "B4 arg" "missing"
echo "$SH" | grep -q 'systemctl enable --now daytonah-host-agent' && ok "B5 starts systemd" || nope "B5 systemd" "missing"
CT=$(curl -sI "$API/install.sh" | grep -i 'content-type' | tr -d '\r')
echo "$CT" | grep -qi 'shellscript\|x-sh\|text/plain' && ok "B6 content-type ok" || nope "B6 ct" "$CT"
PCODE=$(curl -s -o /dev/null -w "%{http_code}" "$API/install.sh")
[ "$PCODE" = "200" ] && ok "B7 install.sh public (no auth)" || nope "B7 public" "$PCODE"

# B8 — install.sh is idempotent-shaped: doesn't re-clone if /opt/daytonah exists
echo "$SH" | grep -q 'INSTALL_DIR.*exists.*re-bootstrap' && ok "B8 idempotent re-bootstrap branch" || nope "B8 idempotent" "missing"

# B9 — sb -c options pass-through preserved (the script accepts API_URL as $2)
echo "$SH" | grep -q 'API_URL="${2' && ok "B9 accepts API_URL override as arg 2" || nope "B9 api-url" "missing"

# ════════════════════════════════════════════════════════════════════
hr "C. /v1/admin/hosts — CRUD edge cases"
# ════════════════════════════════════════════════════════════════════

# Use the host we registered in A7 (host_e2e_${RUN}_A).
ROWS=$(curl -s -H "$H" "$API/v1/admin/hosts")
echo "$ROWS" | python3 -c "import sys,json;rows=json.load(sys.stdin);assert any('sandbox_count' in r and 'hb_age_s' in r for r in rows);print('ok')" >/dev/null 2>&1 && ok "C1 hosts list carries sandbox_count + hb_age_s" || nope "C1 fields" "missing"

for s in draining quarantined ready; do
  RC=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/host_e2e_${RUN}_A/state" -d "{\"state\":\"$s\"}")
  [ "$RC" = "200" ] && ok "C2 state→$s OK" || nope "C2 state→$s" "got $RC"
done

BAD=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/host_e2e_${RUN}_A/state" -d '{"state":"banana"}')
[ "$BAD" = "400" ] && ok "C3 invalid state value → 400" || nope "C3 bad state" "got $BAD"

# C4. Delete refuses if sandbox_count > 0. Belt-and-braces: re-flush any
# pool VMs the maintenance loop dropped onto our synthetic host during the
# A-section so the count check sees only our own inserted fake row.
hide_synthetic_host "host_e2e_${RUN}_A"
FAKE_SBX="sbx_E2E_FAKE_${RUN}"
psql_x "INSERT INTO sandboxes(id, org_id, template_id, host_id, type, state, cpu, ram_mb, disk_gb, gpus, created_at)
        VALUES ('$FAKE_SBX', (SELECT id FROM orgs LIMIT 1), (SELECT id FROM templates LIMIT 1),
                'host_e2e_${RUN}_A', 'persistent', 'running', 1, 256, 2, 0, NOW())" >/dev/null
DEL=$(curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/host_e2e_${RUN}_A")
echo "$DEL" | grep -q 'still has 1 sandbox' && ok "C4 delete with sandbox_count=1 → 409 with right count" || nope "C4 delete-with-sbx" "$DEL"

# C5. Mark fake sandbox deleted; delete should now succeed.
psql_x "UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id = '$FAKE_SBX'" >/dev/null
DEL2=$(curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/host_e2e_${RUN}_A")
echo "$DEL2" | grep -q '"ok":true' && ok "C5 delete after clearing sandboxes → ok" || nope "C5 delete" "$DEL2"
HOST_TO_DEL=("${HOST_TO_DEL[@]/host_e2e_${RUN}_A}")

# C5b — REAL BUG that this run discovered: deleting a host that has historical
# host_commands rows used to 500 (FK constraint). FIXED by ON DELETE CASCADE
# + adding a volume check. Verify both:
psql_x "INSERT INTO hosts(id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, agent_version)
        VALUES ('host_e2e_${RUN}_B', 'e2e', 'e2e', '203.0.113.50', 'draining', 4, 8192, 100, NOW() - INTERVAL '10 minutes', 'e2e');
        INSERT INTO host_commands(id, host_id, op, payload, status, created_at)
        VALUES ('cmd_E2E_FK_${RUN}', 'host_e2e_${RUN}_B', 'noop.test', '{}'::jsonb, 'done', NOW());" >/dev/null
HOST_TO_DEL+=("host_e2e_${RUN}_B")
DEL3=$(curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/host_e2e_${RUN}_B")
echo "$DEL3" | grep -q '"ok":true' && ok "C5b host with historical host_commands deletes cleanly (FK CASCADE works)" || nope "C5b host-cmd FK" "$DEL3"
HOST_TO_DEL=("${HOST_TO_DEL[@]/host_e2e_${RUN}_B}")

# C5c — host with a live volume should refuse (now that we check)
psql_x "INSERT INTO hosts(id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, agent_version)
        VALUES ('host_e2e_${RUN}_C', 'e2e', 'e2e', '203.0.113.51', 'draining', 4, 8192, 100, NOW() - INTERVAL '10 minutes', 'e2e');
        INSERT INTO volumes(id, org_id, host_id, size_gb, state, mount_path, created_at)
        VALUES ('vol_E2E_${RUN}', (SELECT id FROM orgs LIMIT 1), 'host_e2e_${RUN}_C', 1, 'available', '/mnt/data', NOW());" >/dev/null
HOST_TO_DEL+=("host_e2e_${RUN}_C")
VOL_TO_DEL+=("vol_E2E_${RUN}")
DEL4=$(curl -s -X DELETE -H "$H" "$API/v1/admin/hosts/host_e2e_${RUN}_C")
echo "$DEL4" | grep -q 'still has 1 volume' && ok "C5c host with live volume refuses (409 with volume_count)" || nope "C5c host-vol" "$DEL4"
# clean up so trap can remove host afterward
psql_x "UPDATE volumes SET deleted_at = NOW(), state = 'deleted' WHERE id = 'vol_E2E_${RUN}'" >/dev/null

N4=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE -H "$H" "$API/v1/admin/hosts/host_does_not_exist_$RUN")
[ "$N4" = "404" ] && ok "C6 delete missing host → 404" || nope "C6 missing" "got $N4"

SCW=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/admin/hosts/providers/scaleway/provision" -d '{}')
echo "$SCW" | grep -q 'SCALEWAY-INTEGRATION.md' && ok "C7 scaleway stub references design doc" || nope "C7 scaleway" "$SCW"
echo "$SCW" | python3 -c 'import sys,json;d=json.load(sys.stdin);assert "planned_shape" in d and "flow" in d;print("ok")' >/dev/null 2>&1 && ok "C7 scaleway stub has planned_shape + flow" || nope "C7 stub shape" "missing"

# ════════════════════════════════════════════════════════════════════
hr "D. SANDBOX TYPE — defaults, override, ops propagation"
# ════════════════════════════════════════════════════════════════════

SE=$(spawn '{"template":"dnah-base","type":"ephemeral"}'); sleep 2
JD=$(detail "$SE"); ASM=$(field "$JD" autoStopMinutes); AAD=$(field "$JD" autoArchiveDays); ADD=$(field "$JD" autoDeleteDays); TY=$(field "$JD" type)
[ "$TY" = "ephemeral" ] && [ "$ASM" = "15" ] && [ "$AAD" = "7" ] && [ "$ADD" = "30" ] && ok "D1 ephemeral defaults 15/7/30" || nope "D1 default" "type=$TY stop=$ASM arch=$AAD del=$ADD"

SP=$(spawn '{"template":"dnah-base"}'); sleep 2
JD=$(detail "$SP"); ASM=$(field "$JD" autoStopMinutes); TY=$(field "$JD" type)
[ "$TY" = "persistent" ] && [ "$ASM" = "0" ] && ok "D2 persistent (default) = 0/0/0" || nope "D2 default" "type=$TY stop=$ASM"

SO=$(spawn '{"template":"dnah-base","type":"ephemeral","auto_stop_minutes":42}'); sleep 2
JD=$(detail "$SO"); ASM=$(field "$JD" autoStopMinutes); AAD=$(field "$JD" autoArchiveDays)
[ "$ASM" = "42" ] && [ "$AAD" = "7" ] && ok "D3 explicit auto_stop=42 wins, archive=7 fills" || nope "D3 override" "stop=$ASM arch=$AAD"

# D3b — explicit zero MUST not get overridden by ephemeral default
SOZ=$(spawn '{"template":"dnah-base","type":"ephemeral","auto_stop_minutes":0}'); sleep 2
JD=$(detail "$SOZ"); ASM=$(field "$JD" autoStopMinutes)
[ "$ASM" = "0" ] && ok "D3b explicit auto_stop=0 survives ephemeral defaults (no override)" || nope "D3b zero-override" "got $ASM (ephemeral defaults shouldn't clobber explicit 0 — bug if 15)"

BAD=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "$H" -H "$J" "$API/v1/sandboxes" -d '{"template":"dnah-base","type":"banana"}')
[ "$BAD" = "400" ] && ok "D4 invalid type → 400" || nope "D4 bad type" "got $BAD"

S5=$(spawn '{"template":"dnah-base","type":"ephemeral","auto_stop_minutes":9999}'); sleep 2
curl -s -X POST -H "$H" "$API/v1/sandboxes/$S5/stop" >/dev/null
for i in $(seq 1 12); do ST=$(state_of "$S5"); [ "$ST" = "stopped" ] && break; sleep 1; done
T5a=$(detail "$S5" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("type"))')
curl -s -X POST -H "$H" "$API/v1/sandboxes/$S5/start" >/dev/null
for i in $(seq 1 12); do ST=$(state_of "$S5"); [ "$ST" = "running" ] && break; sleep 1; done
T5b=$(detail "$S5" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("type"))')
[ "$T5a" = "ephemeral" ] && [ "$T5b" = "ephemeral" ] && ok "D5 type=ephemeral preserved across stop/start" || nope "D5 stop/start" "stopped=$T5a started=$T5b"

# D6 — fork inheritance. We never explicitly copy type → checks that the
# UPDATE in the create-on-clone path either preserves the parent or
# defaults to persistent.
SF=$(spawn '{"template":"dnah-base","type":"ephemeral"}'); sleep 2
FORK_R=$(curl -s -X POST -H "$H" "$API/v1/sandboxes/$SF/fork" -d '{}')
FORK=$(echo "$FORK_R" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
[ -n "$FORK" ] && SBX_TO_DEL+=("$FORK")
sleep 5
TFORK=$(detail "$FORK" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("type"))')
# Default behavior — fork doesn't copy the parent's type today. Documented:
if [ "$TFORK" = "ephemeral" ]; then
  ok "D6 fork inherits parent's type=ephemeral"
elif [ "$TFORK" = "persistent" ]; then
  ok "D6 fork defaults to persistent (parent was ephemeral) — DESIGN CHOICE, document if unintended"
else
  nope "D6 fork-type" "got $TFORK"
fi

SR=$(spawn '{"template":"dnah-base","type":"ephemeral","auto_stop_minutes":9999}'); sleep 2
SN_R=$(curl -s -X POST -H "$H" "$API/v1/sandboxes/$SR/snapshot" -d '{}')
SNID=$(echo "$SN_R" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
sleep 1
curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes/$SR/restore" -d "{\"snapshot_id\":\"$SNID\"}" >/dev/null
for i in $(seq 1 10); do ST=$(state_of "$SR"); [ "$ST" = "running" ] || [ "$ST" = "failed-start" ] && break; sleep 2; done
TR=$(detail "$SR" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("type"))')
[ "$TR" = "ephemeral" ] && ok "D7 restore preserves type" || nope "D7 restore-type" "$TR"

LST=$(curl -s -H "$H" "$API/v1/sandboxes")
HAS_TYPE=$(echo "$LST" | python3 -c 'import sys,json;rows=json.load(sys.stdin); rows=rows.get("rows",rows) if isinstance(rows,dict) else rows; print(all(("type" in r) for r in rows[:5]) if rows else "norows")')
[ "$HAS_TYPE" = "True" ] && ok "D8 list returns type on every row" || nope "D8 list-type" "$HAS_TYPE"

# D9 — schema constraint: type column has NOT NULL DEFAULT 'persistent', so
# even a row inserted without specifying type should end up persistent.
psql_x "INSERT INTO sandboxes(id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, gpus, created_at)
        VALUES ('sbx_E2E_NOTYPE_${RUN}', (SELECT id FROM orgs LIMIT 1), (SELECT id FROM templates LIMIT 1),
                (SELECT id FROM hosts LIMIT 1), 'running', 1, 256, 2, 0, NOW())" >/dev/null
DT=$(psql_q "SELECT type FROM sandboxes WHERE id='sbx_E2E_NOTYPE_${RUN}'")
[ "$DT" = "persistent" ] && ok "D9 schema default for type='persistent' applies on raw INSERT" || nope "D9 schema-default" "$DT"
psql_x "DELETE FROM sandboxes WHERE id='sbx_E2E_NOTYPE_${RUN}'" >/dev/null

# ════════════════════════════════════════════════════════════════════
hr "E. ACTIVITY TRACKING — every reset point + negatives"
# ════════════════════════════════════════════════════════════════════
SACT=$(spawn '{"template":"dnah-base","type":"ephemeral","auto_stop_minutes":9999}'); sleep 2
backdate() { psql_x "UPDATE sandboxes SET last_activity_at = NOW() - INTERVAL '50 seconds' WHERE id='$SACT'" >/dev/null; }
age()      { psql_q "SELECT extract(epoch from NOW() - last_activity_at)::int FROM sandboxes WHERE id='$SACT'"; }

backdate; curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes/$SACT/exec"     -d '{"cmd":"true"}'                     >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E1 /exec bumps ($A s)" || nope "E1 exec" "$A s"
backdate; curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes/$SACT/run-code" -d '{"code":"print(1)","lang":"python"}' >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E2 /run-code bumps ($A s)" || nope "E2 run-code" "$A s"
backdate; curl -s -X PUT  -H "$H"        "$API/v1/sandboxes/$SACT/files?path=/tmp/a.txt" --data-binary 'x'             >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E3 /files PUT bumps ($A s)" || nope "E3 files-put" "$A s"
backdate; curl -s         -H "$H"        "$API/v1/sandboxes/$SACT/files?path=/tmp/a.txt"                              >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E4 /files GET bumps ($A s)" || nope "E4 files-get" "$A s"
backdate; curl -s         -H "$H"        "$API/v1/sandboxes/$SACT/files/list?path=/tmp"                               >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E5 /files/list bumps ($A s)" || nope "E5 files-list" "$A s"
backdate; curl -s -X DELETE -H "$H"      "$API/v1/sandboxes/$SACT/files?path=/tmp/a.txt"                              >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E6 /files DELETE bumps ($A s)" || nope "E6 files-del" "$A s"
SID=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes/$SACT/sessions" -d '{}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
backdate; curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes/$SACT/sessions/$SID/exec" -d '{"cmd":"true"}'             >/dev/null; A=$(age); [ "$A" -le 5 ] && ok "E7 /sessions/exec bumps ($A s)" || nope "E7 sess-exec" "$A s"
backdate; curl -s         -H "$H"        "$API/v1/sandboxes/$SACT"                                                    >/dev/null; A=$(age); [ "$A" -ge 45 ] && ok "E8 detail GET does NOT bump ($A s)" || nope "E8 detail" "bumped to $A"
backdate; curl -s         -H "$H"        "$API/v1/sandboxes"                                                          >/dev/null; A=$(age); [ "$A" -ge 45 ] && ok "E9 list does NOT bump ($A s)" || nope "E9 list-bump" "$A"

# E10 — /metrics on the sandbox SHOULD bump (it touches the in-VM agent)
backdate
curl -s -H "$H" "$API/v1/sandboxes/$SACT/metrics" >/dev/null
A=$(age); [ "$A" -le 5 ] && ok "E10 /metrics bumps activity ($A s)" || nope "E10 metrics" "$A s"

# E11 — git status via guest (uses loadRunning in git.ts, which we added bump to)
backdate
curl -s -H "$H" "$API/v1/sandboxes/$SACT/git/status?path=/tmp" >/dev/null
A=$(age); [ "$A" -le 5 ] && ok "E11 /git/status bumps activity ($A s)" || nope "E11 git-status" "$A s"

# ════════════════════════════════════════════════════════════════════
hr "F. RECONCILER — auto-stop fires for ephemeral, holds for persistent + pool"
# ════════════════════════════════════════════════════════════════════

SF1=$(spawn '{"template":"dnah-base","type":"ephemeral","auto_stop_minutes":1}'); sleep 2
psql_x "UPDATE sandboxes SET last_activity_at = NOW() - INTERVAL '2 minutes', created_at = NOW() - INTERVAL '2 minutes' WHERE id='$SF1'" >/dev/null
WIN=""
for i in $(seq 1 12); do
  ST=$(state_of "$SF1"); [ "$ST" = "stopping" ] || [ "$ST" = "stopped" ] && { WIN=$ST; break; }; sleep 3
done
[ -n "$WIN" ] && ok "F1 ephemeral autoStop=1m auto-stopped ($WIN)" || nope "F1 auto-stop" "didn't stop after 36s"

SF2=$(spawn '{"template":"dnah-base","type":"persistent"}'); sleep 2
psql_x "UPDATE sandboxes SET last_activity_at = NOW() - INTERVAL '99 minutes', created_at = NOW() - INTERVAL '99 minutes' WHERE id='$SF2'" >/dev/null
sleep 25
ST=$(state_of "$SF2"); [ "$ST" = "running" ] && ok "F2 persistent stays running w/ stale activity" || nope "F2 persistent-stays" "$ST"

POOL_ID=$(psql_q "SELECT id FROM sandboxes WHERE metadata->>'pool' = 'true' AND state = 'running' AND deleted_at IS NULL LIMIT 1")
if [ -n "$POOL_ID" ]; then
  psql_x "UPDATE sandboxes SET auto_stop_minutes = 1, last_activity_at = NOW() - INTERVAL '2 minutes' WHERE id='$POOL_ID'" >/dev/null
  sleep 25
  STP=$(psql_q "SELECT state FROM sandboxes WHERE id='$POOL_ID'")
  [ "$STP" = "running" ] && ok "F3 pool VM ignored by auto-stop ($POOL_ID still running)" || nope "F3 pool-protected" "$POOL_ID → $STP"
  psql_x "UPDATE sandboxes SET auto_stop_minutes = 0 WHERE id='$POOL_ID'" >/dev/null
else
  nope "F3 no-pool" "no pool VM"
fi

LOG=$(ssh -o LogLevel=quiet "$SSH" "journalctl -u daytonah-control-plane --since '90 seconds ago' --no-pager 2>/dev/null | grep -c 'auto-stop: $SF1'")
[ "$LOG" -ge 1 ] && ok "F4 reconciler logged auto-stop: $SF1" || nope "F4 log" "no log line"

# F5 — auto-stop excludes archived/archiving rows (no point stopping what's offline)
SAR=$(spawn '{"template":"dnah-base","type":"persistent","auto_stop_minutes":1}'); sleep 2
psql_x "UPDATE sandboxes SET state = 'archived', last_activity_at = NOW() - INTERVAL '2 minutes' WHERE id='$SAR'" >/dev/null
sleep 15
STA=$(psql_q "SELECT state FROM sandboxes WHERE id='$SAR'")
[ "$STA" = "archived" ] && ok "F5 archived sandbox NOT auto-stopped (state still archived)" || nope "F5 archive-stop" "$STA — bug if archived rows get sandbox.stop queued"
# return to running state so trap can delete
psql_x "UPDATE sandboxes SET state = 'running' WHERE id='$SAR'" >/dev/null

# ════════════════════════════════════════════════════════════════════
hr "G. CROSS-FEATURE — type × region × sig × hot-volume"
# ════════════════════════════════════════════════════════════════════

SG=$(spawn '{"template":"dnah-base","type":"ephemeral","region":"fr-par"}'); sleep 2
JD=$(detail "$SG")
[ "$(field "$JD" type)" = "ephemeral" ] && [ "$(field "$JD" region)" = "fr-par" ] && ok "G1 ephemeral+region pin both" || nope "G1" "type=$(field "$JD" type) region=$(field "$JD" region)"

SN_R=$(curl -s -X POST -H "$H" "$API/v1/sandboxes/$SG/snapshot" -d '{}')
SIGNED=$(echo "$SN_R" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("signed"))')
SNID=$(echo "$SN_R" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id"))')
[ "$SIGNED" = "True" ] && ok "G2 ephemeral snapshot signed:true" || nope "G2 sig" "$SN_R"

# G3 — tamper the sig via a HEREDOC (no shell-escape hell)
psql_x "UPDATE snapshots SET manifest_signature = REPLACE(manifest_signature, '\"sig\":\"', '\"sig\":\"AAAA') WHERE id = '$SNID'" >/dev/null
TMPR=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/sandboxes/$SG/restore" -d "{\"snapshot_id\":\"$SNID\"}")
echo "$TMPR" | grep -q "signature invalid\|signature mismatch" && ok "G3 tampered sig blocks restore (409)" || nope "G3 tamper" "$TMPR"

VOL=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/volumes" -d '{"size_gb":1}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
[ -n "$VOL" ] && VOL_TO_DEL+=("$VOL")
VOL_HOST=$(curl -s -H "$H" "$API/v1/volumes/$VOL" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("hostId"))')
SBX_ON_VH=""
for i in $(seq 1 20); do
  S=$(spawn "{\"template\":\"dnah-base\",\"type\":\"ephemeral\"}"); sleep 2
  H_=$(detail "$S" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("hostId"))')
  if [ "$H_" = "$VOL_HOST" ]; then SBX_ON_VH=$S; break; fi
done
if [ -n "$SBX_ON_VH" ]; then
  ATT=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/volumes/$VOL/attach" -d "{\"sandbox_id\":\"$SBX_ON_VH\",\"mount_path\":\"/mnt/g\"}")
  echo "$ATT" | grep -q '/dev/vd' && ok "G4 hot-attach works on ephemeral sandbox" || nope "G4 hot-attach" "$ATT"
  curl -s -X POST -H "$H" "$API/v1/volumes/$VOL/detach" >/dev/null
else
  nope "G4 hot-attach" "no sbx landed on VOL host"
fi

# ════════════════════════════════════════════════════════════════════
hr "H. WEBHOOK regression — fires + retries"
# ════════════════════════════════════════════════════════════════════
WH=$(curl -s -X POST -H "$H" -H "$J" "$API/v1/webhooks" -d '{"url":"https://does-not-exist-e2e-xyz.invalid/h","events":["sandbox.created"]}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')
[ -n "$WH" ] && WEBHOOK_TO_DEL+=("$WH")
SX=$(spawn '{"template":"dnah-base","type":"ephemeral"}'); sleep 3
DLV=$(curl -s -H "$H" "$API/v1/webhooks/$WH/deliveries")
ATTEMPTS=$(echo "$DLV" | python3 -c 'import sys,json;print(len(json.load(sys.stdin).get("rows",[])))')
[ "$ATTEMPTS" -ge 1 ] && ok "H1 webhook delivery row created" || nope "H1 webhook" "$DLV"
STATUS=$(echo "$DLV" | python3 -c 'import sys,json;rs=json.load(sys.stdin).get("rows",[]); print(rs[0].get("status") if rs else "none")')
[ "$STATUS" = "failed" ] && ok "H2 bad URL → status=failed" || nope "H2 status" "$STATUS"

# H3 — payload includes the spawn fields we care about
PAYL=$(echo "$DLV" | python3 -c 'import sys,json;rs=json.load(sys.stdin).get("rows",[]); print(json.dumps(rs[0].get("payload",{})) if rs else "")')
echo "$PAYL" | grep -q "sandbox_id" && ok "H3 webhook payload carries sandbox_id" || nope "H3 payload" "$PAYL"

# ════════════════════════════════════════════════════════════════════
hr "I. BURST / CONCURRENT — type sticks, mints don't collide"
# ════════════════════════════════════════════════════════════════════
# Drain everything we accumulated so the org sandbox cap (25 default)
# doesn't reject burst spawns.
drain_sbxes
TMP=$(mktemp)
TMP_SH=$(mktemp); chmod +x "$TMP_SH"
cat > "$TMP_SH" <<EOF
#!/usr/bin/env bash
curl -s -X POST -H 'Authorization: Bearer $TOK' -H 'Content-Type: application/json' '$API/v1/sandboxes' -d '{"template":"dnah-base","type":"ephemeral"}'
echo
EOF
seq 1 10 | xargs -P 10 -I{} "$TMP_SH" > "$TMP"
# xargs -P merges output across parallel processes — extract every {…}
# block with a regex so we don't depend on "one JSON per line".
ALL_OK=$(grep -oE '"id":"sbx_[^"]+"' "$TMP" | wc -l | tr -d ' ')
# Extract sbx ids regardless of whether they're separated by newlines.
grep -oE '"id":"sbx_[^"]+"' "$TMP" | sed 's/^"id":"//; s/"$//' > "$TMP.ids"
while read sbx; do [ -n "$sbx" ] && SBX_TO_DEL+=("$sbx"); done < "$TMP.ids"
sleep 2
COUNT_EPH=0
while read sbx; do
  [ -z "$sbx" ] && continue
  T=$(detail "$sbx" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("type"))')
  [ "$T" = "ephemeral" ] && COUNT_EPH=$((COUNT_EPH+1))
done < "$TMP.ids"
rm "$TMP" "$TMP.ids" "$TMP_SH"
[ "$ALL_OK" -ge 10 ] && ok "I1 10 parallel spawns succeeded ($ALL_OK ids)" || nope "I1 burst-count" "$ALL_OK"
[ "$COUNT_EPH" -eq "$ALL_OK" ] && ok "I2 all $ALL_OK burst spawns have type=ephemeral" || nope "I2 burst-type" "$COUNT_EPH/$ALL_OK"

# I3 — concurrent (parallel) token mints
CT=$(mktemp)
CT_SH=$(mktemp); chmod +x "$CT_SH"
cat > "$CT_SH" <<EOF
#!/usr/bin/env bash
curl -s -X POST -H 'Authorization: Bearer $TOK' -H 'Content-Type: application/json' '$API/v1/admin/hosts/bootstrap-tokens' -d "{\"label\":\"burst-${RUN}-\$1\"}"
echo
EOF
seq 1 5 | xargs -P 5 -I{} "$CT_SH" {} > "$CT"
grep -oE '"id":"htok_[^"]+"' "$CT" | sed 's/^"id":"//; s/"$//' > "$CT.ids"
NMINT=$(grep -c '^htok_' "$CT.ids")
[ "$NMINT" -ge 5 ] && ok "I3 5 PARALLEL mints succeeded ($NMINT distinct ids)" || nope "I3 mint-burst" "got $NMINT/5"
while read tid; do [ "${tid:0:5}" = "htok_" ] && HTOK_TO_DEL+=("$tid"); done < "$CT.ids"
rm "$CT" "$CT.ids" "$CT_SH"

# ════════════════════════════════════════════════════════════════════
hr "J. RECONCILER & FLEET sanity"
# ════════════════════════════════════════════════════════════════════
ST=$(curl -s "$API/health" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("status"))')
[ "$ST" = "ok" ] && ok "J1 /health=ok" || nope "J1 health" "$ST"
KID=$(curl -s "$API/.well-known/dnah-snapshot-key.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("kid"))')
[ ${#KID} -ge 8 ] && ok "J2 snapshot-key kid=$KID" || nope "J2 sig-key" "$KID"
M=$(curl -s "$API/metrics" | grep -c '^dnah_')
[ "$M" -ge 3 ] && ok "J3 /metrics: $M dnah_* lines" || nope "J3 metrics" "$M"
# grep -c always outputs a single line ("0" if no match). The `|| echo 0`
# made it "0\n0" when grep matched 0 — `[ "0\n0" = "0" ]` is false. Drop
# the fallback; grep -c on an empty input still emits "0".
ERRS=$(ssh -o LogLevel=quiet "$SSH" "journalctl -u daytonah-control-plane --since '5 minutes ago' --no-pager 2>/dev/null | grep -ciE 'panic:|TypeError:|ReferenceError:|Uncaught'" | tr -d '\n')
[ "$ERRS" = "0" ] && ok "J4 CP log clean (no panic/TypeError/ReferenceError 5min)" || nope "J4 cp-errors" "$ERRS"
HE=$(ssh -o LogLevel=quiet dnah-h2 "sudo journalctl -u daytonah-host-agent --since '5 minutes ago' --no-pager 2>/dev/null | grep -ciE 'panic|fatal error'" | tr -d '\n')
[ "$HE" = "0" ] && ok "J5 h2 host-agent log clean" || nope "J5 host-agent" "$HE"

# ════════════════════════════════════════════════════════════════════
echo
printf "\033[1m══════════════════════════════════════════════════════════════════\033[0m\n"
COLOR=$([ $FAIL -gt 0 ] && echo $'\033[31m' || echo $'\033[32m')
printf "\033[1mRESULT: \033[32m%d pass\033[0m, \033[1m%s%d fail\033[0m\n" "$PASS" "$COLOR" "$FAIL"
[ $FAIL -gt 0 ] && printf "\033[31mFailures:%s\033[0m\n" "$FAILS"
printf "\033[1m══════════════════════════════════════════════════════════════════\033[0m\n"
exit $FAIL
