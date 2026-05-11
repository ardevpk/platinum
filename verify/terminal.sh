#!/usr/bin/env bash
# E2E: browser-style terminal — connect WS to /v1/sandboxes/:id/terminal,
# send a shell command, expect output back.

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
WS_API=$(echo "$API" | sed 's|^http|ws|')
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"
ok()  { printf "\033[32m✓\033[0m %s\n" "$*"; }
err() { printf "\033[31m✗\033[0m %s\n" "$*"; exit 1; }
log() { printf "\033[36m▶\033[0m %s\n" "$*"; }
H="Authorization: Bearer ${TOKEN}"
J="Content-Type: application/json"

log "1/4 create sandbox"
RESP=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":512}")
SBX=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "$SBX"

log "2/4 wait running"
for i in $(seq 1 20); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 1
done
[ "$STATE" = "running" ] || err "no running"
ok "running"

log "3/4 connect WS terminal — send 'echo dnah-pty-test\\n' and read output"
URL="${WS_API}/v1/sandboxes/${SBX}/terminal?token=${TOKEN}"
OUT=$(python3 -c "
import sys, asyncio
try:
    import websockets
except ImportError:
    print('install: pip install websockets', file=sys.stderr); sys.exit(2)

async def go():
    async with websockets.connect('$URL', max_size=2**20) as ws:
        await asyncio.sleep(0.5)
        await ws.send('echo dnah-pty-test\n')
        out = b''
        try:
            for _ in range(20):
                msg = await asyncio.wait_for(ws.recv(), timeout=1.0)
                out += msg if isinstance(msg, (bytes,bytearray)) else msg.encode()
                if b'dnah-pty-test' in out: break
        except asyncio.TimeoutError: pass
        sys.stdout.buffer.write(out)

asyncio.run(go())
" 2>&1) || true
echo "$OUT" | grep -q dnah-pty-test || err "no marker in pty output: $OUT"
ok "pty echoed marker"

log "4/4 cleanup"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX}" -H "$H" >/dev/null
ok "deleted"

echo ""
echo "════════════════════════════════════════════════════"
echo " ✅ DaytoNah web-PTY E2E PASS"
echo "════════════════════════════════════════════════════"
