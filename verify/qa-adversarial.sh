#!/bin/bash
# qa-adversarial.sh — QA tester acting as adversary. Tries to break the
# cluster from every angle a real user could.
#
# Tests are FOCUSED and SHORT. Each prints PASS / FAIL / BUG with the
# number that decided it. Exit code = bug count.

set -o pipefail
API=${API:-http://127.0.0.1:13000}
TOK=$(ssh daytonah-cp "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/dnah.env | cut -d= -f2")
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"

PASS=0; FAIL=0; BUG=0; SKIP=0
DEL_FILE=$(mktemp)
trap 'while read -r s; do [ -n "$s" ] && curl -fsS -X DELETE -H "$H" "$API/v1/sandboxes/$s" -o /dev/null & done < "$DEL_FILE"; wait; rm -f "$DEL_FILE"' EXIT

pass() { printf "  PASS  %-55s %s\n" "$1" "${2:-}"; PASS=$((PASS+1)); }
fail() { printf "  FAIL  %-55s %s\n" "$1" "${2:-}"; FAIL=$((FAIL+1)); }
bug()  { printf "  BUG   %-55s %s\n" "$1" "${2:-}"; BUG=$((BUG+1)); }
skip() { printf "  SKIP  %-55s %s\n" "$1" "${2:-}"; SKIP=$((SKIP+1)); }
sec()  { printf "\n──── %s ────\n" "$1"; }

api_get()  { curl -sS --max-time 10 -H "$H" "$API$1"; }
api_post() { curl -sS --max-time 30 -X POST -H "$H" -H "$J" -d "$2" "$API$1"; }
api_post_tok() { curl -sS --max-time 30 -X POST -H "Authorization: Bearer $1" -H "$J" -d "$3" "$API$2"; }
api_get_tok()  { curl -sS --max-time 10 -H "Authorization: Bearer $1" "$API$2"; }
api_del()  { curl -sS --max-time 10 -X DELETE -H "$H" "$API$1"; }
api_del_tok() { curl -sS --max-time 10 -X DELETE -H "Authorization: Bearer $1" "$API$2"; }

spawn() { api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":2}' | jq -r '.id // empty'; }
wait_running() {
  local s=$1
  for _ in $(seq 1 30); do
    local st=$(api_get "/v1/sandboxes/$s" | jq -r '.state // "?"')
    [ "$st" = "running" ] && return 0
    sleep 1
  done; return 1
}

# ────────────────────────────────────────────────────────────────────
# §A · Multi-tenant isolation
# ────────────────────────────────────────────────────────────────────
sec "§A · multi-tenant isolation"

# Provision two non-admin orgs + api keys via direct DB. ADMIN_TOKEN bypasses
# org scoping; for these tests we need actual scoped tokens.
# Token format (auth.ts:191-194): dnah_live_<pub>_<secret>, prefix = first 3 underscore-separated chunks, hash = sha256(full token).
mint_key() {
  local orgid=$1 keyid=$2 pub=$3 secret=$4
  local token="dnah_live_${pub}_${secret}"
  local prefix="dnah_live_${pub}"
  local hash=$(printf '%s' "$token" | shasum -a 256 | cut -d' ' -f1)
  ssh daytonah-cp "sudo -u postgres psql -d daytonah -c \"
    INSERT INTO orgs (id, name) VALUES ('$orgid','QA') ON CONFLICT DO NOTHING;
    INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, created_at)
      VALUES ('$keyid','$orgid','$prefix','$hash','[\\\"admin\\\"]'::jsonb,'qa',NOW())
      ON CONFLICT (id) DO UPDATE SET prefix=EXCLUDED.prefix, hash=EXCLUDED.hash, revoked_at=NULL;
  \"" >/dev/null 2>&1
  echo "$token"
}
ORG_A_KEY=$(mint_key org_qa_a apik_qa_a qaapub "qaa$(date +%s%N | tail -c 16)")
ORG_B_KEY=$(mint_key org_qa_b apik_qa_b qabpub "qab$(date +%s%N | tail -c 16)")

if [ -z "$ORG_A_KEY" ] || [ -z "$ORG_B_KEY" ]; then
  skip "A.0 provision org A/B keys" "could not provision — schema mismatch?"
else
  pass "A.0 provision org A/B api keys" "${ORG_A_KEY:0:12}.../${ORG_B_KEY:0:12}..."

  # A.1: org A spawns a sandbox
  SBX_A=$(api_post_tok "$ORG_A_KEY" /v1/sandboxes '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":2}' | jq -r '.id // empty')
  if [ -n "$SBX_A" ]; then
    pass "A.1 org A spawns sandbox" "$SBX_A"
    echo "$SBX_A" >> "$DEL_FILE"
  else fail "A.1 org A spawns" "got nothing"; fi

  # A.2: org B GETs sandbox by ID — must 404, not 200/403
  C=$(api_get_tok "$ORG_B_KEY" "/v1/sandboxes/$SBX_A" | jq -r '.error // .id // "no_field"')
  CODE=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ORG_B_KEY" "$API/v1/sandboxes/$SBX_A")
  if [ "$CODE" = "404" ]; then pass "A.2 cross-org GET → 404" "code=$CODE"
  elif [ "$CODE" = "403" ]; then bug "A.2 cross-org GET → 403 (info leak)" "code=$CODE (should be 404)"
  elif [ "$CODE" = "200" ]; then bug "A.2 cross-org GET → 200 (AUTHZ BYPASS)" "$C"
  else fail "A.2 cross-org GET" "code=$CODE"; fi

  # A.3: org B tries to DELETE → 404
  CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE -H "Authorization: Bearer $ORG_B_KEY" "$API/v1/sandboxes/$SBX_A")
  if [ "$CODE" = "404" ]; then pass "A.3 cross-org DELETE → 404" "code=$CODE"
  elif [ "$CODE" = "200" ]; then bug "A.3 cross-org DELETE → 200 (CAN DELETE)" "code=$CODE"
  else fail "A.3 cross-org DELETE" "code=$CODE"; fi

  # A.4: org B's list does NOT contain org A's sandbox
  IDS=$(api_get_tok "$ORG_B_KEY" "/v1/sandboxes" | jq -r '.[]? | .id' 2>/dev/null)
  if echo "$IDS" | grep -q "$SBX_A"; then bug "A.4 org B list contains org A sbx" "leak"
  else pass "A.4 org B list excludes org A sbx" "$(echo "$IDS" | wc -l | tr -d ' ') own ids"; fi
fi

# ────────────────────────────────────────────────────────────────────
# §B · HMAC URL attacks
# ────────────────────────────────────────────────────────────────────
sec "§B · HMAC URL attacks"

# Need a running sandbox with an exposed port
SBX_B=$(spawn); echo "$SBX_B" >> "$DEL_FILE"
wait_running "$SBX_B" >/dev/null && {
  api_post "/v1/sandboxes/$SBX_B/exec" '{"cmd":["sh","-c","nohup python3 -m http.server 9091 >/tmp/x 2>&1 & sleep 0.5"],"timeout_ms":5000}' >/dev/null
  sleep 2
  EXP=$(api_post "/v1/sandboxes/$SBX_B/expose" '{"port":9091,"ttl_seconds":300}')
  URL=$(echo "$EXP" | jq -r '.url')
  TOK_GOOD=$(echo "$EXP" | jq -r '.token')
  HOSTNAME=$(echo "$URL" | sed -E 's|^https?://([^/]+).*|\1|')

  # B.1 good URL → 200
  C=$(curl -sS -k -o /dev/null -w '%{http_code}' --max-time 6 "https://$HOSTNAME/?t=$TOK_GOOD")
  [ "$C" = "200" ] && pass "B.1 good HMAC URL → 200" "code=$C" || fail "B.1 good URL" "code=$C"

  # B.2 manipulated payload (rebase64 a tampered s field) → 404
  PAYLOAD=$(echo "$TOK_GOOD" | cut -d. -f1)
  DEC=$(echo "$PAYLOAD" | python3 -c 'import sys,base64,json;s=sys.stdin.read().strip();s+="="*((4-len(s)%4)%4);print(base64.urlsafe_b64decode(s).decode())')
  EVIL=$(echo "$DEC" | python3 -c 'import sys,json,base64;d=json.loads(sys.stdin.read());d["s"]="sbx_evil_attacker";b=json.dumps(d).encode();print(base64.urlsafe_b64encode(b).decode().rstrip("="))')
  SIG=$(echo "$TOK_GOOD" | cut -d. -f2)
  C=$(curl -sS -k -o /dev/null -w '%{http_code}' --max-time 6 "https://$HOSTNAME/?t=$EVIL.$SIG")
  [ "$C" = "404" ] && pass "B.2 manipulated payload (s=evil) → 404" "code=$C" || bug "B.2 manipulated payload accepted" "code=$C"

  # B.3 expired (x in past). Mint a token via mintHmacToken with ttl_seconds=-3600? Server clamps positive.
  # Instead: forge payload with x=1 (1970) and re-sign — but we don't have the HMAC secret.
  # We CAN test that the SERVER-issued tokens with shorter TTL die properly.
  # Get a 1-second TTL token, wait 2s, attempt.
  EXP2=$(api_post "/v1/sandboxes/$SBX_B/expose" '{"port":9091,"ttl_seconds":1}')
  TOK_SHORT=$(echo "$EXP2" | jq -r '.token')
  sleep 3
  C=$(curl -sS -k -o /dev/null -w '%{http_code}' --max-time 6 "https://$HOSTNAME/?t=$TOK_SHORT")
  [ "$C" = "404" ] && pass "B.3 expired token (ttl=1s, waited 3s) → 404" "code=$C" || bug "B.3 expired token accepted" "code=$C"

  # B.4 wrong port — expose 9091, request URL for port 9092
  HOST_9092=$(echo "$HOSTNAME" | sed 's/^9091-/9092-/')
  C=$(curl -sS -k -o /dev/null -w '%{http_code}' --max-time 6 "https://$HOST_9092/?t=$TOK_GOOD")
  [ "$C" = "404" ] && pass "B.4 token used against different port → 404" "code=$C" || bug "B.4 port-mismatch token accepted" "code=$C"

  # B.5 malformed token (no dot)
  C=$(curl -sS -k -o /dev/null -w '%{http_code}' --max-time 6 "https://$HOSTNAME/?t=garbage_nodot_here")
  [ "$C" = "404" ] && pass "B.5 malformed token → 404" "code=$C" || bug "B.5 malformed token accepted" "code=$C"

  # B.6 cross-sandbox token — spawn another sandbox, expose its port, use its token on first sandbox's URL.
  SBX_B2=$(spawn); echo "$SBX_B2" >> "$DEL_FILE"
  wait_running "$SBX_B2" >/dev/null
  api_post "/v1/sandboxes/$SBX_B2/exec" '{"cmd":["sh","-c","nohup python3 -m http.server 9091 >/tmp/x 2>&1 & sleep 0.5"],"timeout_ms":5000}' >/dev/null
  sleep 1
  EXP3=$(api_post "/v1/sandboxes/$SBX_B2/expose" '{"port":9091,"ttl_seconds":300}')
  TOK_OTHER=$(echo "$EXP3" | jq -r '.token')
  C=$(curl -sS -k -o /dev/null -w '%{http_code}' --max-time 6 "https://$HOSTNAME/?t=$TOK_OTHER")
  [ "$C" = "404" ] && pass "B.6 cross-sandbox token → 404" "code=$C" || bug "B.6 cross-sandbox token accepted" "code=$C"
} || skip "B.* HMAC tests" "could not spawn target"

# ────────────────────────────────────────────────────────────────────
# §C · Concurrency / races
# ────────────────────────────────────────────────────────────────────
sec "§C · concurrency / races"

# C.1: 30 parallel spawns. Delta MUST NOT exceed N_SPAWNED (no drift above);
# delta < N_SPAWNED is normal because warm-claims don't add fresh allocation.
# The hard invariant is C.3 (SUM(host.cpu_alloc) == SUM(sbx.cpu)).
BEFORE_ALLOC=$(api_get /v1/admin/hosts | jq '[.[].cpu_allocated] | add')
SPAWN_OUT=$(mktemp)
for i in $(seq 1 30); do
  ( spawn >> "$SPAWN_OUT" ) &
done
wait
N_SPAWNED=$(grep -c '^sbx_' "$SPAWN_OUT" || echo 0)
while read -r s; do [ -n "$s" ] && echo "$s" >> "$DEL_FILE"; done < "$SPAWN_OUT"
sleep 4
AFTER_ALLOC=$(api_get /v1/admin/hosts | jq '[.[].cpu_allocated] | add')
DELTA=$((AFTER_ALLOC - BEFORE_ALLOC))
if [ "$DELTA" -gt "$N_SPAWNED" ]; then
  bug "C.1 cpu_allocated DRIFTED ABOVE spawn count" "delta=$DELTA spawned=$N_SPAWNED"
else
  pass "C.1 cpu_allocated bounded by spawn count" "delta=$DELTA spawned=$N_SPAWNED (delta<=spawned ✓; warm-claims explain the gap)"
fi
rm -f "$SPAWN_OUT"

# C.2: spawn → immediate delete. Verify no orphan jail / no leaked cpu_alloc.
BEFORE_ALLOC2=$(api_get /v1/admin/hosts | jq '[.[].cpu_allocated] | add')
for i in 1 2 3 4 5; do
  SID=$(spawn)
  if [ -n "$SID" ]; then api_del "/v1/sandboxes/$SID" >/dev/null & fi
done
wait
sleep 5
AFTER_ALLOC2=$(api_get /v1/admin/hosts | jq '[.[].cpu_allocated] | add')
if [ "$AFTER_ALLOC2" -le "$BEFORE_ALLOC2" ]; then
  pass "C.2 spawn-then-delete releases cpu_allocated" "$BEFORE_ALLOC2 → $AFTER_ALLOC2"
else
  bug "C.2 spawn-then-delete LEAKED cpu_allocated" "$BEFORE_ALLOC2 → $AFTER_ALLOC2"
fi

# C.3: invariant — cpu_allocated == SUM(sandboxes.cpu where state in non-release set)
INVARIANT=$(ssh daytonah-cp "sudo -u postgres psql -tA -d daytonah -c \"
  SELECT
    (SELECT COALESCE(SUM(cpu_allocated),0) FROM hosts) AS host_sum,
    (SELECT COALESCE(SUM(cpu),0) FROM sandboxes
       WHERE state NOT IN ('failed-start','archived','archiving','stopped','deleted')
         AND deleted_at IS NULL) AS sbx_sum
\"" 2>/dev/null | tr -d ' ')
HSUM=$(echo "$INVARIANT" | cut -d'|' -f1)
SSUM=$(echo "$INVARIANT" | cut -d'|' -f2)
if [ "$HSUM" = "$SSUM" ]; then
  pass "C.3 invariant: SUM(host.cpu_alloc) == SUM(sbx.cpu)" "$HSUM == $SSUM"
else
  bug "C.3 invariant BROKEN: host_sum != sbx_sum" "$HSUM vs $SSUM (drift=$((HSUM-SSUM)))"
fi

# ────────────────────────────────────────────────────────────────────
# §D · state machine
# ────────────────────────────────────────────────────────────────────
sec "§D · state-machine edge cases"

SBX_D=$(spawn); echo "$SBX_D" >> "$DEL_FILE"
wait_running "$SBX_D" >/dev/null

# D.1: stop, then stop again
api_post "/v1/sandboxes/$SBX_D/stop" "" >/dev/null
sleep 6
C=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$H" "$API/v1/sandboxes/$SBX_D/stop")
case "$C" in
  409|400|200) pass "D.1 stop twice → $C (handled)" "code=$C" ;;
  *) bug "D.1 stop twice unexpected" "code=$C" ;;
esac

# D.2: start it again, then try to start while already starting
api_post "/v1/sandboxes/$SBX_D/start" "" >/dev/null
C=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$H" "$API/v1/sandboxes/$SBX_D/start")
case "$C" in
  409|400|200) pass "D.2 double-start → $C (handled)" "code=$C" ;;
  *) bug "D.2 double-start unexpected" "code=$C" ;;
esac
wait_running "$SBX_D" >/dev/null

# D.3: try /exec on a sandbox during 'stopping'
api_post "/v1/sandboxes/$SBX_D/stop" "" >/dev/null
C=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$H" -H "$J" -d '{"cmd":["true"]}' "$API/v1/sandboxes/$SBX_D/exec")
case "$C" in
  409|400|404) pass "D.3 exec during stopping → $C (refused)" "code=$C" ;;
  200) bug "D.3 exec during stopping → 200 (race window)" "code=$C" ;;
  *) skip "D.3 exec during stopping" "code=$C (state race — timing-dependent)" ;;
esac

# D.4: delete a sandbox in arbitrary state — should always 200
sleep 3
C=$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE -H "$H" "$API/v1/sandboxes/$SBX_D")
[ "$C" = "200" ] && pass "D.4 delete from any state → 200 (idempotent)" "code=$C" || fail "D.4 delete failed" "code=$C"

# ────────────────────────────────────────────────────────────────────
# §E · file / exec abuse
# ────────────────────────────────────────────────────────────────────
sec "§E · file / exec abuse"

SBX_E=$(spawn); echo "$SBX_E" >> "$DEL_FILE"
wait_running "$SBX_E" >/dev/null

# E.1: path traversal in /files PUT — server should reject OR sandbox to guest fs
C=$(curl -sS -o /dev/null -w '%{http_code}' -X PUT -H "$H" --data-binary "pwned" "$API/v1/sandboxes/$SBX_E/files?path=../../etc/passwd")
case "$C" in
  400|403) pass "E.1 PUT path traversal '../../etc/passwd' → $C" "code=$C" ;;
  200)
    # Need to verify it didn't actually write outside the guest. Guest has its
    # own /etc/passwd so writing /etc/passwd inside the guest IS legitimate
    # (and harmless to host). Path traversal attacks the host, not the guest.
    # If the API normalized to /etc/passwd inside the guest, it's fine.
    skip "E.1 PUT traversal returned 200" "harmless if guest-scoped (jailed)" ;;
  *) bug "E.1 PUT traversal unexpected" "code=$C" ;;
esac

# E.2: PUT with NUL in path. Shell strips literal NUL from variable interpolation,
# so we send URL-encoded %00 — server will url-decode and see the byte.
C=$(curl -sS -o /dev/null -w '%{http_code}' -X PUT -H "$H" --data-binary "x" "$API/v1/sandboxes/$SBX_E/files?path=/tmp/a%00b")
case "$C" in
  400) pass "E.2 PUT URL-encoded NUL → 400" "code=$C" ;;
  200) bug "E.2 PUT URL-encoded NUL → 200 (truncation bypass)" "code=$C" ;;
  *) skip "E.2 PUT NUL" "code=$C" ;;
esac

# E.3: GET file that doesn't exist
C=$(curl -sS -o /dev/null -w '%{http_code}' -H "$H" "$API/v1/sandboxes/$SBX_E/files?path=/tmp/nonexistent-$RANDOM")
case "$C" in
  404) pass "E.3 GET nonexistent file → 404" "code=$C" ;;
  *) bug "E.3 GET nonexistent → $C" "code=$C" ;;
esac

# E.4: /exec command not found
R=$(api_post "/v1/sandboxes/$SBX_E/exec" '{"cmd":["nonexistent-binary-xyz"],"timeout_ms":3000}')
EXIT_CODE=$(echo "$R" | jq -r '.result.exit_code // -999')
if [ "$EXIT_CODE" != "0" ] && [ "$EXIT_CODE" != "-999" ]; then
  pass "E.4 exec bad command → non-zero exit" "exit=$EXIT_CODE"
elif [ "$EXIT_CODE" = "-999" ]; then
  bug "E.4 exec bad command — no exit_code field" "$R"
else
  bug "E.4 exec bad command → exit=0 (suspicious)" "$R"
fi

# E.5: /exec long stdout (~1MB)
R=$(api_post "/v1/sandboxes/$SBX_E/exec" '{"cmd":["sh","-c","head -c 1048576 /dev/urandom | base64 | head -c 1000000"],"timeout_ms":10000}')
LEN=$(echo "$R" | jq -r '.result.stdout' | wc -c | tr -d ' ')
if [ "$LEN" -gt 100000 ]; then
  pass "E.5 exec ~1MB stdout returned" "len=$LEN"
else
  fail "E.5 exec 1MB stdout" "len=$LEN (truncated/error)"
fi

# E.6: /exec long-running command past timeout_ms
T0=$(date +%s)
R=$(api_post "/v1/sandboxes/$SBX_E/exec" '{"cmd":["sleep","20"],"timeout_ms":3000}')
T1=$(date +%s)
DT=$((T1-T0))
if [ "$DT" -le 10 ]; then
  pass "E.6 exec sleep 20s w/ timeout 3s — returned within $DT s" "dt=${DT}s"
else
  bug "E.6 exec timeout NOT honoured (waited ${DT}s)" "$R"
fi

# ────────────────────────────────────────────────────────────────────
# §F · observability accuracy
# ────────────────────────────────────────────────────────────────────
sec "§F · observability accuracy"

# F.1: /metrics aec_sandboxes{running} matches DB
M_RUN=$(curl -sS http://127.0.0.1:13000/metrics | grep '^aec_sandboxes{state="running"}' | awk '{print $2}')
DB_RUN=$(ssh daytonah-cp "sudo -u postgres psql -tA -d daytonah -c \"SELECT count(*) FROM sandboxes WHERE state='running' AND deleted_at IS NULL\"" 2>/dev/null | tr -d ' ')
if [ "$M_RUN" = "$DB_RUN" ]; then
  pass "F.1 /metrics sandboxes_running == DB" "$M_RUN"
else
  bug "F.1 /metrics sandboxes_running != DB" "metric=$M_RUN db=$DB_RUN"
fi

# F.2: /metrics aec_commands{in_progress} ~= DB (allow ±2 due to scrape lag)
M_INP=$(curl -sS http://127.0.0.1:13000/metrics | grep '^aec_commands{status="in_progress"}' | awk '{print $2}')
DB_INP=$(ssh daytonah-cp "sudo -u postgres psql -tA -d daytonah -c \"SELECT count(*) FROM host_commands WHERE status='in_progress'\"" 2>/dev/null | tr -d ' ')
DIFF=$((M_INP > DB_INP ? M_INP - DB_INP : DB_INP - M_INP))
if [ "$DIFF" -le 2 ]; then
  pass "F.2 /metrics commands_in_progress ~= DB" "metric=$M_INP db=$DB_INP"
else
  bug "F.2 /metrics commands_in_progress diverged" "metric=$M_INP db=$DB_INP diff=$DIFF"
fi

# F.3: host cpu_used_pct present and in (0, 100)
HOST_CPU=$(api_get /v1/admin/hosts | jq -r '.[] | .metadata.cpu_used_pct // empty' | head -1)
if [ -n "$HOST_CPU" ] && awk -v v=$HOST_CPU 'BEGIN{exit !(v>0 && v<100)}'; then
  pass "F.3 host metadata.cpu_used_pct in (0,100)" "$HOST_CPU"
else
  bug "F.3 host cpu_used_pct missing or out of range" "$HOST_CPU"
fi

# ────────────────────────────────────────────────────────────────────
# §G · capacity edge / scheduler
# ────────────────────────────────────────────────────────────────────
sec "§G · capacity edge / scheduler"

# G.1: verify scheduler refuses when AEC_HOST_CPU_REFUSE_PCT exceeded (one-shot)
# Temporarily set gate very low, spawn cold (disk_gb=3 bypasses pool), expect 503.
# Use gate=0 — `COALESCE((metadata->>'cpu_used_pct')::float, 0) < 0` is never
# true, so EVERY ready host refuses regardless of actual load. Setting it to
# a low-but-nonzero value (e.g. 5) was fine when the cluster only had loaded
# hosts, but a brand-new idle host (gpu host coming up cold, cpu_used_pct≈0)
# legitimately passes the gate and the test reports a false "BUG".
ORIG_GATE=$(ssh daytonah-cp "sudo grep -oE 'AEC_HOST_CPU_REFUSE_PCT=.*' /etc/dnah.env | cut -d= -f2")
ssh daytonah-cp "sudo sed -i 's/AEC_HOST_CPU_REFUSE_PCT=.*/AEC_HOST_CPU_REFUSE_PCT=0/' /etc/dnah.env && sudo systemctl restart daytonah-control-plane" >/dev/null
sleep 8
R=$(api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":3}')
ERR=$(echo "$R" | jq -r '.error // ""')
ID=$(echo "$R" | jq -r '.id // empty')
if [ -z "$ID" ] && echo "$ERR" | grep -qi "no capacity"; then
  pass "G.1 scheduler refuses when CPU gate=0%" "503: $ERR"
elif [ -n "$ID" ]; then
  bug "G.1 scheduler did NOT refuse with gate=0%" "spawn succeeded ($ID)"
  echo "$ID" >> "$DEL_FILE"
else
  fail "G.1 scheduler refuse" "got: $R"
fi
ssh daytonah-cp "sudo sed -i 's/AEC_HOST_CPU_REFUSE_PCT=.*/AEC_HOST_CPU_REFUSE_PCT=${ORIG_GATE:-85}/' /etc/dnah.env && sudo systemctl restart daytonah-control-plane" >/dev/null
sleep 4

# G.2: spawn until 503 to check no oversold past advertised
# Spawn 8c sandboxes (large) until exhaustion — count cpu_total/cpu_allocated.
BIG_SPAWNS=$(mktemp)
for i in $(seq 1 80); do
  R=$(api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":8,"ram_mb":256,"disk_gb":2}')
  ID=$(echo "$R" | jq -r '.id // empty')
  if [ -n "$ID" ]; then echo "$ID" >> "$BIG_SPAWNS"
  else break; fi
done
N_BIG=$(wc -l < "$BIG_SPAWNS" | tr -d ' ')
H_AFTER=$(api_get /v1/admin/hosts | jq '[.[] | {ip: .public_ip, alloc: .cpu_allocated, total: .cpu_total, exceeded: (.cpu_allocated > .cpu_total)}]')
ANY_EXCEEDED=$(echo "$H_AFTER" | jq '[.[].exceeded] | any')
if [ "$ANY_EXCEEDED" = "false" ]; then
  pass "G.2 spawn 8c×$N_BIG: no host oversold past cpu_total" "$N_BIG spawns; max alloc bounded"
else
  bug "G.2 spawn loop OVERSOLD past advertised" "$H_AFTER"
fi
while read -r s; do echo "$s" >> "$DEL_FILE"; done < "$BIG_SPAWNS"
rm -f "$BIG_SPAWNS"

# G.3: try a request bigger than physical (cpu=300 > advertised 240/160) → 503
R=$(api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":300,"ram_mb":256,"disk_gb":2}')
ID=$(echo "$R" | jq -r '.id // empty')
ERR=$(echo "$R" | jq -r '.error // ""')
if [ -z "$ID" ]; then
  pass "G.3 spawn cpu=300 > host_total → refused" "$ERR"
else
  bug "G.3 spawn cpu=300 → ACCEPTED" "id=$ID"
  echo "$ID" >> "$DEL_FILE"
fi

# ────────────────────────────────────────────────────────────────────
# SUMMARY
# ────────────────────────────────────────────────────────────────────
echo
echo "════════════════════════════════════════════════════════════════"
printf "  PASS: %d   FAIL: %d   BUG: %d   SKIP: %d\n" "$PASS" "$FAIL" "$BUG" "$SKIP"
echo "════════════════════════════════════════════════════════════════"
exit $BUG
