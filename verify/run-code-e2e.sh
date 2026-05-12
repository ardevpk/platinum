#!/usr/bin/env bash
# Code-interpreter + E2B-compat shim e2e:
# 1. POST /v1/sandboxes accepts E2B's body shape ({ templateID })
# 2. POST /:id/run-code runs python / bash / node
# 3. POST /:id/pause + /:id/resume aliases work (Cube + E2B SDK names)
# 4. GET /v1/sandboxes returns a list (E2B SDK calls this on startup)
set -euo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

echo "═══ E2B-shape create (templateID) ═══"
RESP=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" \
  -d '{"templateID":"dnah-base","metadata":{"agent":"e2b-style"},"envVars":{"FOO":"bar"}}')
echo "$RESP"
SBX=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
echo "id=$SBX  ✓"

# Wait running
for i in $(seq 1 60); do
  S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] && break; sleep 0.1
done

# Wait for in-vm agent
for i in $(seq 1 30); do
  R=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
  echo "$R" | grep -q '"ok":true' && break; sleep 0.2
done

echo
echo "═══ /run-code python ═══"
PY=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/run-code -H "$H" -H "$J" \
  -d '{"code":"import math; print(math.pi)","lang":"python"}')
echo "$PY"
echo "$PY" | grep -q '3.14' || { echo "FAIL python output"; exit 1; }
echo "  python  ✓"

echo
echo "═══ /run-code bash ═══"
BSH=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/run-code -H "$H" -H "$J" \
  -d '{"code":"echo $((6*7))","lang":"bash"}')
echo "$BSH"
echo "$BSH" | grep -q '"stdout":"42' || { echo "FAIL bash output"; exit 1; }
echo "  bash  ✓"

echo
echo "═══ /pause ═══"
curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" -H "$J"
echo
for i in $(seq 1 200); do
  S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "stopped" ] && break
  [ "$S" = "failed-start" ] && break
  sleep 0.05
done
[ "$S" = "stopped" ] || { echo "FAIL pause state=$S"; exit 1; }
echo "  paused  ✓"

echo
echo "═══ /resume ═══"
curl -fsS -X POST $API/v1/sandboxes/$SBX/resume -H "$H" -H "$J"
echo
for i in $(seq 1 400); do
  S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] && break
  [ "$S" = "failed-start" ] && break
  sleep 0.05
done
[ "$S" = "running" ] || { echo "FAIL resume state=$S"; exit 1; }
echo "  resumed  ✓"

echo
echo "═══ GET /v1/sandboxes (listing) ═══"
COUNT=$(curl -fsS $API/v1/sandboxes -H "$H" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
echo "  count=$COUNT  ✓"

curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null
echo
echo "PASS — E2B-shape body, /run-code (py+bash), /pause+/resume, GET listing"
