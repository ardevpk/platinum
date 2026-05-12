#!/usr/bin/env bash
# Test WebSocket proxy through edge-proxy.
set -uo pipefail
API=${DNAH_API_URL:-http://127.0.0.1:3000}
TOKEN=${DNAH_TOKEN:-dev_admin_token_change_me}
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

RESP=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}')
ID=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
echo "sandbox: $ID"
sleep 1

echo "1) install websockets in VM"
curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","apk add --no-cache py3-pip 2>&1 | tail -1; pip install --break-system-packages websockets 2>&1 | tail -1"]}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"])'

echo "2) write echo server + start"
cat > /tmp/wsech.py <<'PYEOF'
import asyncio, websockets
async def echo(ws):
    async for msg in ws:
        await ws.send("echo: " + msg)
async def main():
    async with websockets.serve(echo, "0.0.0.0", 8888):
        await asyncio.Future()
asyncio.run(main())
PYEOF
SIZE=$(stat -c %s /tmp/wsech.py)
curl -fsS -X PUT "$API/v1/sandboxes/$ID/files?path=/tmp/wsech.py" -H "$H" --data-binary @/tmp/wsech.py
echo
curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","nohup python3 /tmp/wsech.py >/tmp/ws.log 2>&1 & sleep 2; ss -ln | grep 8888 || (cat /tmp/ws.log; echo NO_LISTENER)"]}' \
  | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("result",{}).get("stdout","NO_RESULT") or d.get("result",{}).get("stderr","NO_STDOUT"))'

echo "3) expose 8888 public"
EXP=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/expose" -H "$H" -H "$J" -d '{"port":8888,"public":true}')
URL=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
echo "url: $URL"
WS_URL="ws${URL#http}"
echo "ws-url: $WS_URL"
sleep 1

echo "4) round-trip WS via edge"
python3 <<PYEOF
import asyncio, websockets
async def t():
    async with websockets.connect("$WS_URL") as ws:
        await ws.send("hello")
        print("got:", await ws.recv())
        await ws.send("world")
        print("got:", await ws.recv())
asyncio.run(t())
PYEOF

curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null
echo "done"
