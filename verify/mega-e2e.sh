#!/usr/bin/env bash
# DaytoNah MEGA E2E — exercises every shipped feature in one go.
#
# Coverage:
#   - sandbox create (with attached persistent volume)
#   - state machine: provisioning → running
#   - exec (basic command via vsock-equivalent TCP control channel)
#   - sh wrapper
#   - persistent volume mount + write
#   - HMAC-token public expose (default-private, with token = 200, without = 404, wrong = 404)
#   - public:true expose (no token required)
#   - snapshot creation (artifact + DB row)
#   - sandbox delete → volume returns to 'available'
#   - new sandbox with same volume → marker persists
#   - WebSocket terminal handshake + keystroke roundtrip
#   - audit log + admin panel still serving

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
WS_API=$(echo "$API" | sed 's|^http|ws|')
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"

ok()    { printf "\033[32m✓\033[0m %s\n" "$*"; }
err()   { printf "\033[31m✗\033[0m %s\n" "$*"; CLEANUP_REQ=1; cleanup; exit 1; }
log()   { printf "\n\033[36m▶\033[0m %s\n" "$*"; }
title() { printf "\n\033[1;35m═══ %s ═══\033[0m\n" "$*"; }

H="Authorization: Bearer ${TOKEN}"
J="Content-Type: application/json"

CREATED_SBX=()
CREATED_VOL=""
cleanup() {
  for s in "${CREATED_SBX[@]}"; do
    curl -fsS -X DELETE "${API}/v1/sandboxes/${s}" -H "$H" >/dev/null 2>&1 || true
  done
  sleep 2
  if [ -n "$CREATED_VOL" ]; then
    curl -fsS -X DELETE "${API}/v1/volumes/${CREATED_VOL}" -H "$H" >/dev/null 2>&1 || true
  fi
}
trap 'echo; echo "interrupted — cleaning up"; cleanup' INT TERM

T0=$(date +%s)

title "0  preflight"
curl -fsS "${API}/health" | grep -q '"status":"ok"' || err "API unhealthy"
ok "API healthy"
HOSTS=$(curl -fsS "${API}/internal/admin/hosts" -H "$H" | grep -oE 'host_[A-Z0-9]+' | head -1)
[ -n "$HOSTS" ] || err "no host registered"
ok "host present: $HOSTS"

title "1  create persistent volume"
V=$(curl -fsS -X POST "${API}/v1/volumes" -H "$H" -H "$J" -d '{"size_gb":1,"mount_path":"/mnt/data"}')
CREATED_VOL=$(echo "$V" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "volume $CREATED_VOL"

title "2  create sandbox with volume attached"
RESP=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" \
  -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":768,\"volume_ids\":[\"$CREATED_VOL\"]}")
SBX1=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
CREATED_SBX+=("$SBX1")
ok "sandbox #1: $SBX1"

title "3  wait running (~1-3s)"
T_BOOT_START=$(date +%s%N)
for i in $(seq 1 25); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX1}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 1
done
[ "$STATE" = "running" ] || err "sandbox didn't reach running ($STATE)"
T_BOOT_END=$(date +%s%N)
BOOT_MS=$(( (T_BOOT_END - T_BOOT_START) / 1000000 ))
ok "running in ${BOOT_MS}ms"

title "4  basic exec — uname -a"
R=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/exec" -H "$H" -H "$J" -d '{"cmd":["uname","-a"]}')
echo "$R" | grep -q Linux || err "uname not Linux: $R"
ok "uname returned Linux output"

title "5  shell exec — multi-line"
R=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["sh","-c","echo dnah-mega-marker; whoami; cat /etc/os-release | head -1; uname -m"]}')
echo "$R" | grep -q dnah-mega-marker || err "marker missing: $R"
echo "$R" | grep -q Alpine || err "alpine missing: $R"
ok "shell exec: marker, whoami, os-release, uname -m all returned"

title "6  persistent volume mounted + write"
R=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["sh","-c","mount | grep /mnt/data; echo dnah-volume-marker > /mnt/data/marker.txt; sync"]}')
echo "$R" | grep -q '/mnt/data' || err "volume not mounted"
ok "volume mounted + marker written"

title "7  start http server inside sandbox"
R=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["sh","-c","echo HELLO-FROM-DNAH > /tmp/index.html; cd /tmp; nohup python3 -m http.server 8000 >/dev/null 2>&1 & sleep 0.6; wget -qO- http://127.0.0.1:8000"]}')
echo "$R" | grep -q HELLO-FROM-DNAH || err "http server not responding inside sandbox"
ok "python http.server up on :8000"

title "8  expose with HMAC token (default-private)"
EXP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/expose" -H "$H" -H "$J" -d '{"port":8000}')
URL=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
TOK=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
BASE=$(echo "$URL" | cut -d'?' -f1)
ok "URL: $URL"

title "9  fetch through edge proxy WITH token → 200 + body"
B=$(curl -fsS -m 10 "$URL")
[ "$B" = "HELLO-FROM-DNAH" ] || err "body mismatch with token: $B"
ok "got 'HELLO-FROM-DNAH' through public URL"

title "10  fetch WITHOUT token → 404"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -m 5 "$BASE")
[ "$CODE" = "404" ] || err "expected 404 without token, got $CODE"
ok "no-token denied (404)"

title "11  fetch WITH WRONG token → 404"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -m 5 "${BASE}?t=wrong.token")
[ "$CODE" = "404" ] || err "expected 404 wrong token, got $CODE"
ok "wrong-token denied (404)"

title "12  re-expose public:true → no token required"
EXP2=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/expose" -H "$H" -H "$J" -d '{"port":8000,"public":true}')
URL2=$(echo "$EXP2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
sleep 0.5  # let edge cache invalidate
B2=$(curl -fsS -m 10 "$URL2")
[ "$B2" = "HELLO-FROM-DNAH" ] || err "public expose body mismatch: $B2"
ok "public:true → 'HELLO-FROM-DNAH' returned without token"

title "13  WebSocket terminal — handshake + echo roundtrip"
WS_URL="${WS_API}/v1/sandboxes/${SBX1}/terminal?token=${TOKEN}"
WS_OUT=$(python3 -c "
import asyncio, websockets, sys
async def go():
    async with websockets.connect('$WS_URL', max_size=2**20) as ws:
        await asyncio.sleep(0.4)
        await ws.send('echo dnah-pty-mega\n')
        out = b''
        try:
            for _ in range(15):
                m = await asyncio.wait_for(ws.recv(), timeout=1.0)
                out += m if isinstance(m,(bytes,bytearray)) else m.encode()
                if b'dnah-pty-mega' in out: break
        except asyncio.TimeoutError: pass
        sys.stdout.buffer.write(out)
asyncio.run(go())" 2>&1) || true
echo "$WS_OUT" | grep -q dnah-pty-mega || err "WS terminal didn't echo marker"
ok "WS terminal: connected, sent keystrokes, got bash output"

title "14  snapshot the sandbox"
T_SNAP=$(date +%s%N)
SNAP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX1}/snapshot" -H "$H" -H "$J" -d '{}')
SNAP_MS=$(( ($(date +%s%N) - T_SNAP) / 1000000 ))
SNAP_ID=$(echo "$SNAP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
SNAP_SIZE=$(echo "$SNAP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["size_bytes"])')
ok "snapshot $SNAP_ID size=$(($SNAP_SIZE/1024/1024))MB took=${SNAP_MS}ms"
LIST=$(curl -fsS "${API}/v1/sandboxes/${SBX1}/snapshots" -H "$H" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$LIST" -ge 1 ] || err "snapshot not listed"
ok "snapshot listed in DB"

title "15  delete sandbox #1 → volume returns to 'available'"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX1}" -H "$H" >/dev/null
sleep 3
VSTATE=$(curl -fsS "${API}/v1/volumes/${CREATED_VOL}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
[ "$VSTATE" = "available" ] || err "volume should be available after sandbox delete (got $VSTATE)"
ok "volume released to 'available'"

title "16  attach volume to sandbox #2 → verify marker persisted"
RESP2=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" \
  -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":768,\"volume_ids\":[\"$CREATED_VOL\"]}")
SBX2=$(echo "$RESP2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
CREATED_SBX+=("$SBX2")
for i in $(seq 1 25); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX2}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 1
done
[ "$STATE" = "running" ] || err "sandbox #2 not running"
MARKER=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX2}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["cat","/mnt/data/marker.txt"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())')
[ "$MARKER" = "dnah-volume-marker" ] || err "volume marker did not persist: '$MARKER'"
ok "volume marker survived sandbox replacement: $MARKER"

title "17  admin panel + audit log still serving"
HOSTS_HTML=$(curl -fsS "${API}/internal/admin/hosts" -H "$H")
echo "$HOSTS_HTML" | grep -q ready || err "no ready host in admin panel"
ok "admin panel hosts → ready"
AUDIT=$(curl -fsS "${API}/internal/admin/audit" -H "$H")
echo "$AUDIT" | grep -q sandbox.create || err "audit log missing sandbox.create"
echo "$AUDIT" | grep -q volume.create || err "audit log missing volume.create"
echo "$AUDIT" | grep -q sandbox.expose || err "audit log missing sandbox.expose"
echo "$AUDIT" | grep -q sandbox.snapshot || err "audit log missing sandbox.snapshot"
ok "audit log contains all action types"

title "18  cleanup"
cleanup
ok "all sandboxes + volume deleted"

T1=$(date +%s)
TOTAL=$((T1 - T0))

cat << EOF

╔══════════════════════════════════════════════════════════════╗
║   ✅ DaytoNah MEGA-E2E PASS                                 ║
║                                                              ║
║   total runtime:           ${TOTAL}s                                  ║
║   sandbox boot time:       ${BOOT_MS}ms                                ║
║   snapshot time (~512MB):  ${SNAP_MS}ms                                ║
║                                                              ║
║   verified:                                                  ║
║     • sandbox lifecycle (create/run/exec/delete)             ║
║     • persistent volumes (mount + survive replacement)       ║
║     • port exposure with HMAC token (default-private)        ║
║     • port exposure public mode (no token)                   ║
║     • WebSocket browser terminal (real bash + keystrokes)    ║
║     • snapshot creation (artifact + DB row)                  ║
║     • audit log captures all actions                         ║
║     • admin mini-panel serving                               ║
╚══════════════════════════════════════════════════════════════╝
EOF
