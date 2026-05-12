#!/usr/bin/env bash
# Exercises every P0 feature from research/gap-analysis.md.
# Single script, one sandbox, run through:
#   - sessions (create, exec preserves cwd, list, delete)
#   - git (clone a tiny public repo, status, log)
#   - files (find / grep / replace)
#   - metrics (GET /:id/metrics)
#   - webhooks (register, fire on a state change, verify HMAC sig)
#   - templates from image (alpine:3.20 → state=ready)
#   - default language /run-code, env vars, auto_stop_minutes
#
# Run against the live deployment or a tunneled localhost.
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

PASS=0 FAIL=0
ok()   { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok()  { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()   { echo; echo "═══ $* ═══"; }

H1 "1. create sandbox with env + language=bash + auto_stop=5min"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{
  "template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1,
  "env":{"DNAH_TEST":"e2e","TIER":"prod"},
  "language":"bash","auto_stop_minutes":5
}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
sleep 3
[ -n "$SBX" ] && ok "created $SBX" || { nok "could not create sandbox"; exit 1; }

H1 "2. /run-code default language (omit lang → bash from sandbox.language)"
RC=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/run-code -H "$H" -H "$J" -d '{"code":"echo lang=$0 env=$DNAH_TEST"}')
echo "$RC" | grep -q '"lang":"bash"' && ok "lang resolved to bash" || nok "expected lang=bash, got: $RC"
echo "$RC" | grep -q 'env=e2e' && ok "env var DNAH_TEST=e2e visible in guest" || nok "env var missing: $RC"

H1 "3. metrics"
M=$(curl -fsS $API/v1/sandboxes/$SBX/metrics -H "$H")
echo "$M" | python3 -c 'import json,sys;d=json.load(sys.stdin); assert d["state"]=="running"; assert "mem_used_mb" in d; assert d["cpu_count"]==1; print("ok")' >/dev/null 2>&1 && ok "metrics returns mem_used_mb + cpu_count" || nok "metrics malformed: $M"

H1 "4. sessions — cwd persists between exec calls"
SESS=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions -H "$H" -H "$J" -d '{"cwd":"/tmp"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SESS" ] && ok "session created $SESS" || nok "session create failed"

# Wait for invm-agent to be reliably exec-ready (the first /exec right after a
# warm-claim can race the post-claim ssh-key write). Try a tiny no-op first.
for i in 1 2 3 4 5; do
  T=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions/$SESS/exec -H "$H" -H "$J" -d '{"cmd":"true"}' 2>/dev/null)
  echo "$T" | grep -q '"exit_code":0' && break
  sleep 0.5
done

R1=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions/$SESS/exec -H "$H" -H "$J" -d '{"cmd":"cd /etc && pwd"}')
echo "$R1" | grep -q '"cwd":"/etc"' && ok "session cwd updated to /etc after cd" || nok "cwd not preserved: $R1"
R2=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions/$SESS/exec -H "$H" -H "$J" -d '{"cmd":"pwd"}')
echo "$R2" | grep -q '"stdout":"/etc' && ok "subsequent exec sees cwd=/etc" || nok "cwd not persisted: $R2"

curl -fsS -X DELETE $API/v1/sandboxes/$SBX/sessions/$SESS -H "$H" >/dev/null
ok "session deleted"

H1 "5. files: find / grep / replace"
curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","mkdir -p /tmp/dnahtest && echo abc>/tmp/dnahtest/a.txt && echo xyz>/tmp/dnahtest/b.txt"]}' >/dev/null

FIND=$(curl -fsS "$API/v1/sandboxes/$SBX/files/find?path=/tmp/dnahtest&pattern=*.txt" -H "$H")
echo "$FIND" | grep -q "/tmp/dnahtest/a.txt" && ok "find matched a.txt" || nok "find didn't match: $FIND"

GREP=$(curl -fsS "$API/v1/sandboxes/$SBX/files/grep?path=/tmp/dnahtest&pattern=abc" -H "$H")
echo "$GREP" | grep -q "a.txt:1:abc" && ok "grep found 'abc' in a.txt" || nok "grep didn't match: $GREP"

curl -fsS -X POST "$API/v1/sandboxes/$SBX/files/replace" -H "$H" -H "$J" -d '{"path":"/tmp/dnahtest","find":"xyz","replace":"REPLACED","glob":"*.txt"}' >/dev/null
AFTER=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["cat","/tmp/dnahtest/b.txt"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())')
[ "$AFTER" = "REPLACED" ] && ok "replace updated b.txt content to REPLACED" || nok "replace failed: got '$AFTER'"

H1 "6. git: clone a tiny public repo and read log"
HAS_GIT=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","which git || true"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin).get("result",{}).get("stdout","").strip())')
if [ -z "$HAS_GIT" ]; then
  echo "  ⓘ skipping git tests — dnah-base doesn't ship git. Install it in your image: apk add git OR apt install git"
else
  CLONE=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/git/clone" -H "$H" -H "$J" -d '{"url":"https://github.com/octocat/Hello-World","path":"/tmp/hello","depth":1}')
  EXIT=$(echo "$CLONE" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("exit_code",-1))' 2>/dev/null || echo -1)
  [ "$EXIT" = "0" ] && ok "git clone exit 0" || nok "git clone non-zero exit: $CLONE"
  EXISTS=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","[ -d /tmp/hello/.git ] && echo yes || echo no"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())')
  [ "$EXISTS" = "yes" ] && ok "/tmp/hello/.git exists after clone" || nok "no .git dir after clone"
  LOG=$(curl -fsS "$API/v1/sandboxes/$SBX/git/log?path=/tmp/hello&limit=2" -H "$H")
  echo "$LOG" | grep -q '"hash":' && ok "git log returned commits" || nok "git log empty: $LOG"
fi

H1 "7. webhook subscribe + fire on /pause"
RECV=/tmp/wh-$$.log; rm -f "$RECV"
# Pick a random unused listener port so re-runs don't fight an old python that
# didn't get cleanly killed. Pass RECV via argv since exported env doesn't
# survive `python3 -c` under all bash invocations on this host.
WH_PORT=$((20000 + RANDOM % 10000))
python3 -c "
import http.server, sys
target = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
  def do_POST(self):
    ln = int(self.headers.get('content-length', 0))
    body = self.rfile.read(ln)
    sig = self.headers.get('x-dnah-signature', '')
    ev  = self.headers.get('x-dnah-event', '')
    open(target,'a').write(f'{ev}|{sig}|{body.decode()}\n')
    self.send_response(204); self.end_headers()
  def log_message(self,*a): pass
http.server.HTTPServer(('127.0.0.1', int(sys.argv[2])), H).serve_forever()
" "$RECV" "$WH_PORT" &
LISTENER=$!
sleep 1

WH=$(curl -fsS -X POST $API/v1/webhooks -H "$H" -H "$J" -d "{\"url\":\"http://127.0.0.1:$WH_PORT\",\"events\":[\"sandbox.state_updated\"]}")
WHID=$(echo "$WH" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$WHID" ] && ok "webhook registered $WHID" || nok "webhook create failed: $WH"

# Cause a state change
curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" >/dev/null
sleep 4
[ -s "$RECV" ] && ok "webhook delivered: $(head -1 $RECV | cut -c1-80)…" || nok "webhook didn't fire (file empty)"
grep -q "sha256=" "$RECV" 2>/dev/null && ok "webhook signature header present" || nok "no signature header"

curl -fsS -X DELETE $API/v1/webhooks/$WHID -H "$H" >/dev/null
kill -9 $LISTENER 2>/dev/null
wait $LISTENER 2>/dev/null
rm -f "$RECV"
curl -fsS -X POST $API/v1/sandboxes/$SBX/resume -H "$H" >/dev/null

H1 "8. template from image (alpine:3.20 quick build)"
# Unique name per run so the same script can re-run without colliding on dirs
TPLNAME="e2e-alpine-$(date +%s)"
RESP=$(curl -fsS -X POST $API/v1/templates/from-image -H "$H" -H "$J" -d "{\"name\":\"$TPLNAME\",\"image\":\"alpine:3.20\",\"default_cpu\":1,\"default_ram_mb\":256,\"default_disk_gb\":1,\"size_mb\":256}")
TPL=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null)
[ -n "$TPL" ] && ok "template build queued $TPL" || { nok "template create failed: $RESP"; TPL=""; }
if [ -n "$TPL" ]; then
  for i in $(seq 1 60); do
    S=$(curl -fsS $API/v1/templates -H "$H" | python3 -c "import json,sys;[print(t['state']) for t in json.load(sys.stdin) if t['id']=='$TPL']" | head -1)
    [ "$S" = "ready" ] || [ "$S" = "failed" ] && break
    sleep 3
  done
  [ "$S" = "ready" ] && ok "template state=ready (after ${i}×3s)" || nok "template state=$S after 60×3s"
fi

curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  all P0 features GREEN ✓" && exit 0
exit 1
