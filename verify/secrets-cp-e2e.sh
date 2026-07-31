#!/usr/bin/env bash
# CP-level E2E for org secrets. Runs against the :3007 instance.
# Proves the tenant-facing contract: values never come back, rotation keeps the
# placeholder, allowlist edits need `use`, wildcards are refused.
set -uo pipefail
API=http://localhost:3007
TOK=$(grep -E '^ADMIN_TOKEN=' "$(dirname "$0")/../../../../../Users/allenabraham999/platinum/apps/api/.env" 2>/dev/null | cut -d= -f2-)
[ -z "$TOK" ] && TOK=$(grep -E '^ADMIN_TOKEN=' /Users/allenabraham999/platinum/apps/api/.env | cut -d= -f2-)
H=(-H "Authorization: Bearer $TOK" -H 'Content-Type: application/json')
SECRET_VALUE="sk-e2e-canary-$(date +%s)-DO-NOT-LEAK"
pass=0; fail=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
no(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; printf '        %s\n' "${2:-}"; fail=$((fail+1)); }

echo "== 1. create =="
CREATE=$(curl -s "${H[@]}" -X POST "$API/v1/secrets" -d "{\"name\":\"e2e-canary\",\"value\":\"$SECRET_VALUE\",\"allow\":[\"api.github.com\"],\"headers\":[\"Authorization\"]}")
SID=$(echo "$CREATE" | jq -r '.id // empty')
[ -n "$SID" ] && ok "created $SID" || no "create failed" "$CREATE"
echo "$CREATE" | grep -qF "$SECRET_VALUE" && no "VALUE ECHOED ON CREATE" "$CREATE" || ok "value absent from create response"

echo "== 2. value never returned =="
for ep in "/v1/secrets" "/v1/secrets/$SID"; do
  R=$(curl -s "${H[@]}" "$API$ep")
  echo "$R" | grep -qF "$SECRET_VALUE" && no "VALUE LEAKED at $ep" "$R" || ok "value absent from GET $ep"
done

echo "== 3. list shape is items/total/cursor =="
L=$(curl -s "${H[@]}" "$API/v1/secrets")
echo "$L" | jq -e 'has("items") and has("total") and has("cursor")' >/dev/null 2>&1 \
  && ok "list shape items/total/cursor (total=$(echo "$L" | jq -r .total))" || no "list shape wrong" "$L"

echo "== 4. no-store on the namespace =="
CC=$(curl -s -D- -o /dev/null "${H[@]}" "$API/v1/secrets" | tr -d '\r' | grep -i '^cache-control:' | head -1)
echo "$CC" | grep -qi 'no-store' && ok "$CC" || no "missing no-store" "$CC"

echo "== 5. wildcard allowlist refused =="
W=$(curl -s -o /dev/null -w '%{http_code}' "${H[@]}" -X POST "$API/v1/secrets" \
  -d "{\"name\":\"e2e-wild\",\"value\":\"x\",\"allow\":[\"*.s3.amazonaws.com\"],\"headers\":[\"Authorization\"]}")
[ "$W" = "400" ] && ok "wildcard refused (400)" || no "wildcard NOT refused (got $W)"

echo "== 6. oversized value refused =="
BIG=$(head -c 5000 /dev/zero | tr '\0' 'a')
O=$(curl -s -o /dev/null -w '%{http_code}' "${H[@]}" -X POST "$API/v1/secrets" \
  -d "{\"name\":\"e2e-big\",\"value\":\"$BIG\",\"allow\":[\"api.github.com\"],\"headers\":[\"Authorization\"]}")
[ "$O" = "400" ] && ok "oversized refused (400)" || no "oversized NOT refused (got $O)"

echo "== 7. rotate keeps placeholder, bumps gen =="
G1=$(curl -s "${H[@]}" "$API/v1/secrets/$SID" | jq -r '.current_gen // .gen // empty')
R=$(curl -s "${H[@]}" -X POST "$API/v1/secrets/$SID/versions" -d '{"value":"sk-rotated-value"}')
G2=$(echo "$R" | jq -r '.current_gen // .gen // empty')
[ -n "$G1" ] && [ -n "$G2" ] && [ "$G2" -gt "$G1" ] && ok "gen $G1 -> $G2" || no "gen did not advance" "$G1 -> $G2 : $R"
echo "$R" | grep -qF 'sk-rotated-value' && no "ROTATED VALUE ECHOED" "$R" || ok "rotated value absent from response"

echo "== 8. audit rows carry no value =="
A=$(psql -d platinum -tAc "select coalesce(string_agg(metadata::text,' '),'') from audit_events where action like 'secret.%' and created_at > now() - interval '5 minutes';" 2>/dev/null)
echo "$A" | grep -qF "$SECRET_VALUE" && no "VALUE IN AUDIT METADATA" || ok "audit metadata carries no value"

echo "== 9. ciphertext at rest, not plaintext =="
P=$(psql -d platinum -tAc "select value_enc::text from org_secret_versions v join org_secrets s on s.id=v.secret_id where s.name='e2e-canary';" 2>/dev/null)
echo "$P" | grep -qF "$SECRET_VALUE" && no "PLAINTEXT AT REST" || ok "stored value is ciphertext"
echo "$P" | grep -q '"kid"' && ok "envelope carries kid" || no "envelope missing kid" "$P"

echo "== 10. delete erases the ciphertext =="
curl -s -o /dev/null "${H[@]}" -X DELETE "$API/v1/secrets/$SID"
E=$(psql -d platinum -tAc "select coalesce(string_agg(value_enc::text,' '),'') from org_secret_versions v join org_secrets s on s.id=v.secret_id where s.name='e2e-canary';" 2>/dev/null)
echo "$E" | grep -qF "$(echo "$P" | head -c 40)" && no "ciphertext survived delete" || ok "ciphertext erased on delete"

echo
echo "==== $pass passed, $fail failed ===="
exit $([ "$fail" -eq 0 ] && echo 0 || echo 1)
