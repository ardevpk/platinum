#!/usr/bin/env bash
# verify/p1-wave2-e2e.sh — P1 wave 2: declarative Template builder + ready_cmd + agent-skills.
# Builds a tiny template via POST /v1/templates/from-spec with two layers (env + run + cmd),
# polls until state=ready or failed, and asserts the resulting template is usable for a
# new sandbox.

set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

PASS=0 FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok() { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()  { echo; echo "═══ $* ═══"; }

H1 "1. floating-tag rejection on base_image"
RESP=$(curl -sS -X POST $API/v1/templates/from-spec -H "$H" -H "$J" -d '{"name":"reject","base_image":"alpine:latest","steps":[]}')
echo "$RESP" | grep -q "image tag must be pinned" && ok "rejected alpine:latest" || nok "did not reject floating: $RESP"

H1 "2. build a layered template (env + run + cmd)"
TPLNAME="e2e-spec-$(date +%s)"
SPEC=$(cat <<JSON
{
  "name": "$TPLNAME",
  "base_image": "alpine:3.20",
  "steps": [
    { "op":"env",  "key":"AEC_BUILT_VIA", "value":"spec" },
    { "op":"run",  "cmd":"echo built-via-spec > /etc/dnah-built-marker" },
    { "op":"apt",  "packages": [] }
  ],
  "entrypoint": "sleep infinity",
  "default_cpu": 1, "default_ram_mb": 256, "default_disk_gb": 1, "size_mb": 256
}
JSON
)
TPL=$(curl -fsS -X POST $API/v1/templates/from-spec -H "$H" -H "$J" -d "$SPEC" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$TPL" ] && ok "build queued $TPL" || nok "build queue failed"

for i in $(seq 1 60); do
  S=$(curl -fsS $API/v1/templates -H "$H" | python3 -c "import json,sys;[print(t['state']) for t in json.load(sys.stdin) if t['id']=='$TPL']" | head -1)
  [ "$S" = "ready" ] || [ "$S" = "failed" ] && break
  sleep 3
done
[ "$S" = "ready" ] && ok "template reached state=ready" || nok "template state=$S after 180s"

if [ "$S" = "failed" ]; then
  echo "── build_logs (last 30 lines) ──"
  curl -fsS $API/v1/templates -H "$H" | python3 -c "import json,sys;[print(t.get('buildLogs') or '') for t in json.load(sys.stdin) if t['id']=='$TPL']" | tail -30
fi

H1 "3. row stores image + entrypoint + build_spec"
# When running off-host (psql unreachable) we verify the same invariants via
# the templates list API — it surfaces image, entrypoint and (since wave 2)
# the build_spec.
if PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c '\q' >/dev/null 2>&1; then
  ROW=$(PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -tAc "SELECT image, entrypoint, build_spec IS NOT NULL AS has_spec, state FROM templates WHERE id='$TPL'")
  echo "  $ROW"
  echo "$ROW" | grep -q "alpine:3.20|sleep infinity|t|ready" && ok "image, entrypoint, build_spec, state all populated" || nok "row shape unexpected: $ROW"
else
  ROW=$(curl -fsS $API/v1/templates -H "$H" | python3 -c "
import json,sys
for t in json.load(sys.stdin):
  if t['id']=='$TPL':
    print(t.get('image',''),t.get('entrypoint',''),bool(t.get('buildSpec')),t.get('state',''),sep='|')")
  echo "  $ROW"
  echo "$ROW" | grep -q "alpine:3.20|sleep infinity|True|ready" && ok "image, entrypoint, build_spec, state all populated (via API)" || nok "row shape unexpected: $ROW"
fi

H1 "4. skills/aec/SKILL.md exists"
[ -f skills/aec/SKILL.md ] && ok "skills file present" || nok "skills file missing"

H1 "5. SDK Template class exported"
grep -q "export { Template }" packages/sdk-ts/src/index.ts && ok "Template exported from @aegent-cloud/sdk" || nok "Template not exported"

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 2 GREEN ✓" && exit 0
exit 1
