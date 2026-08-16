#!/usr/bin/env bash
# Unit tests for the managed --enroll mode added to install-cache-node.sh.
# Sibling to install-cache-node.test.sh, same harness pattern: a fake $PATH of
# shell stand-ins for Linux-only tools (this runs on macOS in CI), source the
# script to unit-test its internal functions directly, grep -Fq for structure.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-cache-node.sh"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"

cat > "$TMP/bin/findmnt" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -n ] && [ "$2" = -o ] && [ "$3" = SOURCE ]; then
  case "$4" in
    /) printf '/dev/vda1\n' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/lsblk" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -J ]; then
  cat "${PT_TEST_LSBLK_JSON:?PT_TEST_LSBLK_JSON not set}"
  exit 0
fi
if [ "$1" = -ndo ]; then
  col="$2"
  case "$col" in
    SERIAL) printf '%s\n' "${PT_TEST_DEV_SERIAL:-}" ;;
    WWN) printf '%s\n' "${PT_TEST_DEV_WWN:-}" ;;
    SIZE) printf '%s\n' "${PT_TEST_DEV_SIZE:-}" ;;
    MODEL) printf '%s\n' "${PT_TEST_DEV_MODEL:-}" ;;
    ROTA) printf '%s\n' "${PT_TEST_DEV_ROTA:-0}" ;;
    FSTYPE) printf '%s\n' "${PT_TEST_DEV_FSTYPE:-}" ;;
    *) printf '\n' ;;
  esac
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/ip" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -j ] && [ "$2" = addr ]; then
  cat "${PT_TEST_IP_JSON:?PT_TEST_IP_JSON not set}"
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/uname" <<'SH'
#!/usr/bin/env bash
[ "${1:-}" = -r ] && { printf '6.8.0-test\n'; exit 0; }
/usr/bin/uname "$@"
SH

cat > "$TMP/bin/blkid" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "${PT_TEST_BLKID_UUID:-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}"
SH

chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"

# shellcheck source=../scripts/install-cache-node.sh
source "$SCRIPT"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# ── Structural: embedded units are byte-identical to their infra/ siblings ──
# (this is how #581-style drift gets caught: the box that runs --enroll never
# has a repo checkout, so these heredocs are the only copy it ever sees.)
write_enroll_cache_agent_unit "$TMP/gen-agent.service"
diff -u "$ROOT/infra/systemd/platinum-cache-agent.service" "$TMP/gen-agent.service" \
  || fail 'embedded platinum-cache-agent.service drifted from infra/systemd/platinum-cache-agent.service'

write_enroll_cache_agent_alert_unit "$TMP/gen-agent-alert.service"
diff -u "$ROOT/infra/systemd/platinum-cache-agent-alert.service" "$TMP/gen-agent-alert.service" \
  || fail 'embedded platinum-cache-agent-alert.service drifted from infra/systemd/platinum-cache-agent-alert.service'

write_enroll_onfailure_alert_script "$TMP/gen-onfailure-alert"
diff -u "$ROOT/infra/scripts/onfailure-alert.sh" "$TMP/gen-onfailure-alert" \
  || fail 'embedded onfailure-alert.sh drifted from infra/scripts/onfailure-alert.sh'

write_enroll_unit_file "$TMP/gen-cache-enroll.service"
diff -u "$ROOT/infra/systemd/platinum-cache-enroll.service" "$TMP/gen-cache-enroll.service" \
  || fail 'embedded platinum-cache-enroll.service drifted from infra/systemd/platinum-cache-enroll.service'

# ── Structural: no token in argv, ExecStart, or any non-secret env file ────
grep -Fq 'ExecStart=/usr/local/libexec/platinum-cache-enroll-apply --enroll --apply-plan' \
  "$ROOT/infra/systemd/platinum-cache-enroll.service" \
  || fail 'oneshot ExecStart is not the fixed, flag-only literal it must be'
if grep -Eq -- '--(token|ctok)(=| )' "$ROOT/infra/systemd/platinum-cache-enroll.service"; then
  fail 'oneshot unit carries token material on its ExecStart line'
fi
if grep -Eq -- '--(token|secret)(=| )' "$SCRIPT"; then
  fail 'installer exposes a token-value command-line argument'
fi
grep -Fq 'ConditionPathExists=/etc/platinum/cache-enroll-token' "$ROOT/infra/systemd/platinum-cache-enroll.service" \
  || fail 'oneshot is missing the ConditionPathExists re-run guard'
grep -Fq 'install -m 0600 -o root -g root "$token_file" "$ENROLL_TOKEN_DEST"' "$SCRIPT" \
  || fail 'persisted enrollment token is not installed 0600 root-only'
grep -Fq 'PT_CACHE_ENROLL_CONTROL_PLANE_URL=$CONTROL_PLANE_URL' "$SCRIPT" \
  || fail 'enroll env file no longer carries the control-plane URL for the oneshot'
if grep -Eq 'PT_CACHE_ENROLL_(TOKEN|CTOK)=' "$SCRIPT"; then
  fail 'enroll env file writer embeds the token itself'
fi

# ── parse_args: new flags ───────────────────────────────────────────────────
ENROLL_MODE=0; APPLY_PLAN_MODE=0; ALLOW_WIPE_SIGNATURES=0; NODE_ID_ARG=''; CONTROL_PLANE_URL=''
parse_args --control-plane https://api.example.test --node cache_abc123 --enroll --apply-plan --allow-wipe-signatures
[ "$ENROLL_MODE" -eq 1 ] || fail '--enroll did not set ENROLL_MODE'
[ "$APPLY_PLAN_MODE" -eq 1 ] || fail '--apply-plan did not set APPLY_PLAN_MODE'
[ "$ALLOW_WIPE_SIGNATURES" -eq 1 ] || fail '--allow-wipe-signatures did not set ALLOW_WIPE_SIGNATURES'
[ "$NODE_ID_ARG" = cache_abc123 ] || fail '--node was not captured'
[ "$CONTROL_PLANE_URL" = https://api.example.test ] || fail '--control-plane (the alias printed by the admin panel) was not captured'

# ── validate_enroll_inputs ──────────────────────────────────────────────────
ENROLL_MODE=1; APPLY_PLAN_MODE=0; ALLOW_WIPE_SIGNATURES=0; TOKEN_MODE=''
NODE_ID_ARG='cache_abc123'; CONTROL_PLANE_URL='https://api.example.test'
validate_enroll_inputs || fail 'valid phase-1 enroll inputs were rejected'

NODE_ID_ARG='has a space'
if (validate_enroll_inputs) >/dev/null 2>&1; then
  fail 'a node id with whitespace was accepted'
fi
NODE_ID_ARG='cache_abc123'

ALLOW_WIPE_SIGNATURES=1; APPLY_PLAN_MODE=0
if (validate_enroll_inputs) >/dev/null 2>&1; then
  fail '--allow-wipe-signatures without --apply-plan was accepted'
fi
ALLOW_WIPE_SIGNATURES=0

APPLY_PLAN_MODE=1; TOKEN_MODE=stdin
if (validate_enroll_inputs) >/dev/null 2>&1; then
  fail '--apply-plan combined with --token-stdin was accepted'
fi
TOKEN_MODE=''; APPLY_PLAN_MODE=0

# --apply-plan pulls control-plane URL and node id from the env file the
# oneshot's EnvironmentFile= supplies, never from argv (see the unit above).
APPLY_PLAN_MODE=1; CONTROL_PLANE_URL=''; NODE_ID_ARG=''
PT_CACHE_ENROLL_CONTROL_PLANE_URL='https://api.example.test' \
  PT_CACHE_ENROLL_NODE_ID='cache_env1' \
  bash -c "source '$SCRIPT'; APPLY_PLAN_MODE=1; validate_enroll_inputs; [ \"\$CONTROL_PLANE_URL\" = https://api.example.test ] && [ \"\$NODE_ID_ARG\" = cache_env1 ]" \
  || fail '--apply-plan did not fall back to the EnvironmentFile-supplied URL/node id'
APPLY_PLAN_MODE=0

# ── extract_plan_fields: shape + the strict charset gate ───────────────────
cat > "$TMP/plan-good.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"10.0.0.12","capacity_bytes":900000000000,
 "plan":{"device_by_id":"/dev/disk/by-id/nvme-Test_SSD_SERIAL123",
         "device_serial":"SERIAL123","device_wwn":"0x5000abc","device_size_bytes":1000000000000,
         "device_model":"Test SSD","filesystem_label":"ptcache","weight":100}}
JSON
out="$(extract_plan_fields "$TMP/plan-good.json")" || fail 'a well-formed approved plan was rejected'
grep -Fq 'BY_ID=/dev/disk/by-id/nvme-Test_SSD_SERIAL123' <<<"$out" || fail 'BY_ID not extracted'
grep -Fq 'SERIAL=SERIAL123' <<<"$out" || fail 'SERIAL not extracted'
grep -Fq 'CAPACITY_BYTES=900000000000' <<<"$out" || fail 'CAPACITY_BYTES not extracted'
grep -Fq 'FS_LABEL=ptcache' <<<"$out" || fail 'FS_LABEL not extracted'

# default filesystem_label when the plan omits it
cat > "$TMP/plan-nolabel.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"10.0.0.12","capacity_bytes":900000000000,
 "plan":{"device_by_id":"/dev/disk/by-id/nvme-Test_SSD_SERIAL123",
         "device_serial":"SERIAL123","device_wwn":"0x5000abc","device_size_bytes":1000000000000,
         "device_model":"Test SSD"}}
JSON
out="$(extract_plan_fields "$TMP/plan-nolabel.json")" || fail 'a plan without filesystem_label was rejected'
grep -Fq 'FS_LABEL=ptcache' <<<"$out" || fail 'default filesystem_label did not apply'

not_approved="$TMP/plan-not-approved.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['status'] = 'awaiting_plan'
json.dump(d, open('$not_approved', 'w'))
"
if (extract_plan_fields "$not_approved") >/dev/null 2>&1; then
  fail 'a not-yet-approved plan was accepted'
fi

# bare /dev/sdX device path in a plan: not a stable identifier, must be refused
bare_dev="$TMP/plan-bare-dev.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_by_id'] = '/dev/sdb'
json.dump(d, open('$bare_dev', 'w'))
"
if (extract_plan_fields "$bare_dev") >/dev/null 2>&1; then
  fail 'a bare /dev/sdX device path in a plan was accepted'
fi
bare_dev2="$TMP/plan-bare-dev2.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_by_id'] = '/dev/nvme0n1'
json.dump(d, open('$bare_dev2', 'w'))
"
if (extract_plan_fields "$bare_dev2") >/dev/null 2>&1; then
  fail 'a bare /dev/nvmeXnY device path in a plan was accepted'
fi

# a newline smuggled into the filesystem label (fstab injection) must be refused
newline_label="$TMP/plan-newline-label.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['filesystem_label'] = 'cache\n/etc evil'
json.dump(d, open('$newline_label', 'w'))
"
if (extract_plan_fields "$newline_label") >/dev/null 2>&1; then
  fail 'a newline in the plan filesystem_label was accepted'
fi

# a shell metacharacter in the by-id path must be refused
shellmeta="$TMP/plan-shellmeta.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_by_id'] = '/dev/disk/by-id/nvme-x; rm -rf /'
json.dump(d, open('$shellmeta', 'w'))
"
if (extract_plan_fields "$shellmeta") >/dev/null 2>&1; then
  fail 'a shell metacharacter in the plan device path was accepted'
fi

# missing serial (empty string) must be refused, same as the disk-side check
noserial="$TMP/plan-noserial.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_serial'] = ''
json.dump(d, open('$noserial', 'w'))
"
if (extract_plan_fields "$noserial") >/dev/null 2>&1; then
  fail 'a plan with an empty device serial was accepted'
fi

# ── assert_*: every disk-refusal path, driven directly (no real disk needed)
if (assert_device_path_is_by_id '/dev/sdb') >/dev/null 2>&1; then fail 'assert_device_path_is_by_id accepted a bare /dev/sdX path'; fi
assert_device_path_is_by_id '/dev/disk/by-id/nvme-abc' || fail 'assert_device_path_is_by_id rejected a valid by-id path'

if (assert_fingerprint_complete '' 'wwn1' 100 'Model') >/dev/null 2>&1; then fail 'assert_fingerprint_complete accepted a missing serial'; fi
if (assert_fingerprint_complete 'ser1' '' 100 'Model') >/dev/null 2>&1; then fail 'assert_fingerprint_complete accepted a missing wwn'; fi
assert_fingerprint_complete 'ser1' 'wwn1' 100 'Model' || fail 'assert_fingerprint_complete rejected a complete fingerprint'

if (assert_fields_match_plan 0 1 1 1) >/dev/null 2>&1; then fail 'assert_fields_match_plan accepted a serial mismatch'; fi
if (assert_fields_match_plan 1 1 1 0) >/dev/null 2>&1; then fail 'assert_fields_match_plan accepted a model mismatch'; fi
assert_fields_match_plan 1 1 1 1 || fail 'assert_fields_match_plan rejected a full match'

if (assert_not_os_disk 1) >/dev/null 2>&1; then fail 'assert_not_os_disk accepted the OS disk'; fi
assert_not_os_disk 0 || fail 'assert_not_os_disk rejected a non-OS disk'

if (assert_not_mounted '/mnt/data') >/dev/null 2>&1; then fail 'assert_not_mounted accepted a mounted device'; fi
assert_not_mounted '' || fail 'assert_not_mounted rejected an unmounted device'

if (assert_no_holders 'dm-0') >/dev/null 2>&1; then fail 'assert_no_holders accepted a device with a holder'; fi
assert_no_holders '' || fail 'assert_no_holders rejected a device with no holders'

if (assert_not_lvm_pv 1) >/dev/null 2>&1; then fail 'assert_not_lvm_pv accepted an LVM PV'; fi
assert_not_lvm_pv 0 || fail 'assert_not_lvm_pv rejected a non-PV device'

if (assert_not_md_member 1) >/dev/null 2>&1; then fail 'assert_not_md_member accepted an mdadm member'; fi
assert_not_md_member 0 || fail 'assert_not_md_member rejected a non-member device'

if (assert_exclusive_open 0) >/dev/null 2>&1; then fail 'assert_exclusive_open accepted a failed O_EXCL open'; fi
assert_exclusive_open 1 || fail 'assert_exclusive_open rejected a successful O_EXCL open'

if (assert_serial_reverified 0) >/dev/null 2>&1; then fail 'assert_serial_reverified accepted a major:minor mismatch'; fi
assert_serial_reverified 1 || fail 'assert_serial_reverified rejected a matching major:minor'

# the wipe-signatures escape hatch: refused without the flag, refused without
# a matching typed serial, accepted only with both
if (assert_signature_allowed 'TYPE="ext4"' 0 '' 'SERIAL123') >/dev/null 2>&1; then
  fail 'a signature was accepted without --allow-wipe-signatures'
fi
if (assert_signature_allowed 'TYPE="ext4"' 1 'WRONGSERIAL' 'SERIAL123') >/dev/null 2>&1; then
  fail 'a signature was accepted with a mistyped serial'
fi
assert_signature_allowed 'TYPE="ext4"' 1 'SERIAL123' 'SERIAL123' \
  || fail 'a signature was rejected despite --allow-wipe-signatures and a matching typed serial'
assert_signature_allowed '' 0 '' 'SERIAL123' \
  || fail 'a blank disk (no signature) required the wipe escape hatch'

# ── idempotent re-run: a matching prior label skips mkfs, anything else does not
is_our_own_prior_format ext4 ptcache ptcache || fail 'a matching prior format was not recognised as idempotent'
if is_our_own_prior_format ext4 someoneelse ptcache; then fail 'a different label was treated as our own prior format'; fi
if is_our_own_prior_format xfs ptcache ptcache; then fail 'a different fstype was treated as our own prior format'; fi
if is_our_own_prior_format '' '' ptcache; then fail 'a blank disk was treated as an idempotent retry'; fi

# ── read_device_facts: the JSON->KEY=VALUE bridge the apply loop parses ────
cat > "$TMP/facts.json" <<'JSON'
{"exists":1,"realpath":"/dev/nvme1n1","kname":"nvme1n1","serial_match":1,"wwn_match":1,
 "size_match":1,"model_match":1,"rotational":0,"holders":"","mounted_at":"",
 "is_os_disk":0,"is_pv":0,"is_md":0,"signature":"","existing_fstype":"","existing_label":"",
 "excl_ok":1,"reverify_serial_ok":1,"flock_ok":1}
JSON
dfields="$(read_device_facts "$TMP/facts.json")"
grep -Fq 'EXISTS=1' <<<"$dfields" || fail 'read_device_facts dropped EXISTS'
grep -Fq 'REALPATH=/dev/nvme1n1' <<<"$dfields" || fail 'read_device_facts dropped REALPATH'
grep -Fq 'SERIAL_MATCH=1' <<<"$dfields" || fail 'read_device_facts dropped SERIAL_MATCH'
grep -Fq 'EXCL_OK=1' <<<"$dfields" || fail 'read_device_facts dropped EXCL_OK'

# ── near-expiry refusal: the 15-minute floor before touching a disk ────────
future="$(python3 -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z")')"
soon="$(python3 -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z")')"
check_token_not_near_expiry "$future" || fail 'a token with an hour of TTL was refused'
if check_token_not_near_expiry "$soon"; then
  fail 'a token 5 minutes from expiry was accepted (must refuse under 15 minutes)'
fi

# ── fstab: UUID + nofail, idempotent on a second apply ──────────────────────
INSTALL_TEMP_DIR="$TMP/fstab-work"
mkdir -p "$INSTALL_TEMP_DIR"
fstab_file="$TMP/fstab"
: > "$fstab_file"
PT_TEST_BLKID_UUID='11111111-2222-3333-4444-555555555555' add_fstab_entry /dev/fake-cache /var/platinum/cache "$fstab_file"
grep -Fq 'UUID=11111111-2222-3333-4444-555555555555 /var/platinum/cache ext4 defaults,nofail 0 2' "$fstab_file" \
  || fail 'fstab entry is not UUID-addressed with nofail'
lines_after_first="$(wc -l < "$fstab_file" | tr -d '[:space:]')"
PT_TEST_BLKID_UUID='11111111-2222-3333-4444-555555555555' add_fstab_entry /dev/fake-cache /var/platinum/cache "$fstab_file"
lines_after_second="$(wc -l < "$fstab_file" | tr -d '[:space:]')"
[ "$lines_after_first" = "$lines_after_second" ] || fail 'a second apply duplicated the fstab entry instead of being idempotent'

# ── inventory JSON shape ────────────────────────────────────────────────────
cat > "$TMP/lsblk-fixture.json" <<'JSON'
{"blockdevices":[
  {"name":"nvme0n1","path":"/dev/nvme0n1","type":"disk","size":2000000000000,"rota":false,"rm":false,
   "model":"Test NVMe","serial":"NVMESERIAL1","wwn":"0x5000abc","fstype":null,"pttype":null,"mountpoint":null,"children":[]},
  {"name":"sda","path":"/dev/sda","type":"disk","size":500000000000,"rota":true,"rm":false,
   "model":"Test HDD","serial":"HDDSERIAL1","wwn":"0x5000def","fstype":null,"pttype":"gpt","mountpoint":null,
   "children":[{"name":"sda1","path":"/dev/sda1","type":"part","fstype":"ext4","mountpoint":"/mnt/data"}]}
]}
JSON
cat > "$TMP/ip-fixture.json" <<'JSON'
[
 {"ifname":"lo","addr_info":[{"family":"inet","local":"127.0.0.1","scope":"host"}]},
 {"ifname":"eth0","addr_info":[{"family":"inet","local":"10.0.0.12","scope":"global"}]},
 {"ifname":"eth1","addr_info":[{"family":"inet","local":"8.8.8.8","scope":"global"}]}
]
JSON
INSTALL_TEMP_DIR="$TMP/inv-work"
mkdir -p "$INSTALL_TEMP_DIR"
PT_TEST_LSBLK_JSON="$TMP/lsblk-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json" \
  build_inventory_json "$TMP/inventory.json"
python3 -c "
import json
d = json.load(open('$TMP/inventory.json'))
assert set(d.keys()) >= {'agent_version','os','kernel','ram_bytes','devices','addresses'}, d.keys()
assert len(d['devices']) == 2, d['devices']
by_name = {x['name']: x for x in d['devices']}
assert by_name['nvme0n1']['serial'] == 'NVMESERIAL1'
assert by_name['nvme0n1']['rotational'] is False
assert by_name['sda']['rotational'] is True
assert by_name['sda']['mounted_at'] == '/mnt/data'
assert by_name['sda']['partition_table'] == 'gpt'
for dev in d['devices']:
    for key in ('name','by_id','serial','wwn','model','size_bytes','rotational','fstype',
                'partition_table','mounted_at','holders','removable','is_os_disk'):
        assert key in dev, (dev, key)
assert len(d['addresses']) == 2, d['addresses']
addrs = {a['address']: a for a in d['addresses']}
assert '127.0.0.1' not in addrs, 'loopback address leaked into inventory'
assert addrs['10.0.0.12']['private'] is True
assert addrs['8.8.8.8']['private'] is False
print('inventory shape OK')
"

# ── ordering: the enroll path's service-user preflight must also run before
# its token-consuming registration (same discipline as the unmanaged path).
enroll_preflight_line="$(grep -nF 'runuser -u platinum-cache -- test -x "$DATA_ROOT"' "$SCRIPT" | tail -1 | cut -d: -f1)"
enroll_register_line="$(grep -nF 'register_node "$token_file"' "$SCRIPT" | tail -1 | cut -d: -f1)"
if [ "$enroll_preflight_line" -ge "$enroll_register_line" ]; then
  fail 'enroll-path service-user data-root preflight must run before token-consuming registration'
fi

printf 'install-cache-node-enroll: pass\n'
