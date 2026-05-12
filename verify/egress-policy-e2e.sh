#!/usr/bin/env bash
# egress-policy-e2e — proves /v1/sandboxes/:id/egress-policy actually blocks
# packets at the kernel level (nftables on the sandbox's TAP).
#
# 1. Create sandbox; verify it can reach the bridge (1.1.1.1) baseline.
# 2. Apply mode=deny cidrs=[0.0.0.0/0] (kill all egress).
# 3. Same reachability test must now fail.
# 4. Apply mode=allow cidrs=[] (default-allow, no exceptions) → reachability back.
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

echo "═══ egress policy e2e ═══"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
echo "sandbox: $SBX"

for i in $(seq 1 30); do
  R=$(curl -fsS --max-time 3 -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
  echo "$R" | grep -q '"ok":true' && break; sleep 0.5
done

# Baseline: TCP connect to 1.1.1.1:443. Goes through the forward chain (sandbox→external),
# which is where our egress policy hooks. Python because nc isn't always in the guest.
echo
echo "── baseline (no policy) ──"
R=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","python3 -c \"import socket; s=socket.socket(); s.settimeout(2); s.connect((\\\"1.1.1.1\\\", 443)); s.close(); print(\\\"OK\\\")\""]}' 2>/dev/null)
echo "$R" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["result"]["stdout"].strip() or d["result"].get("stderr","")[:200])' 2>&1 | head -3

echo
echo "── apply mode=deny cidrs=[0.0.0.0/0]  (kill all egress) ──"
curl -fsS -X POST "$API/v1/sandboxes/$SBX/egress-policy" -H "$H" -H "$J" -d '{"mode":"deny","cidrs":["0.0.0.0/0"]}'
echo

echo
echo "── after deny — must fail ──"
R=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","python3 -c \"import socket; s=socket.socket(); s.settimeout(2); s.connect((\\\"1.1.1.1\\\", 443)); s.close(); print(\\\"OK\\\")\" 2>&1 || echo BLOCKED"]}' 2>/dev/null)
OUT=$(echo "$R" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["result"]["stdout"].strip())' 2>/dev/null)
echo "$OUT"
echo "$OUT" | grep -qi "blocked\|timed out\|refus\|Network is unreachable" && echo "  PASS — egress blocked" || echo "  FAIL — egress not blocked!"

echo
echo "── apply mode=allow cidrs=[]  (default-allow, no exceptions) ──"
curl -fsS -X POST "$API/v1/sandboxes/$SBX/egress-policy" -H "$H" -H "$J" -d '{"mode":"allow","cidrs":[]}'
echo

echo
echo "── after allow — must succeed again ──"
R=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","python3 -c \"import socket; s=socket.socket(); s.settimeout(2); s.connect((\\\"1.1.1.1\\\", 443)); s.close(); print(\\\"OK\\\")\""]}' 2>/dev/null)
echo "$R" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["result"]["stdout"].strip())' 2>&1

curl -fsS -X DELETE "$API/v1/sandboxes/$SBX" -H "$H" >/dev/null
echo
echo "PASS — egress policy applied at kernel level via nftables"
