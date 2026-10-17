#!/bin/sh
# Ship ascent + benchloop + benchboard to the prod observability sandbox and
# (re)start both as managed processes.  Usage: deploy-panel.sh [sim|live] [extra loop env as K=V ...]
set -e
MODE="${1:-sim}"; shift 2>/dev/null || true
S=${PANEL_SCRATCH:?set PANEL_SCRATCH to a private dir holding prod-panel-pass.txt}
SB=sbx_01M4VPT5H44XHDSNBHHFN6JXHW
SRC=$(cd "$(dirname "$0")" && pwd)
umask 077
cd "$SRC"
# Never ship a board that cannot render: parse its script, then run one tick
# against empty data and against the last real /data payload (board_check.js).
python3 -c "import re,sys; sys.path.insert(0,'$SRC'); import benchboard; open('$S/board.js','w').write(chr(10).join(re.findall(r'<script>(.*?)</script>', benchboard.HTML, re.S)))"
node --check "$S/board.js"
echo '{}' > "$S/board-empty.json"
node "$SRC/board_check.js" "$S/board-empty.json" "$S/board.js" >/dev/null
[ -s "$S/panel-data.json" ] && node "$SRC/board_check.js" "$S/panel-data.json" "$S/board.js" >/dev/null
echo "board render check ok"
# The Load Lab page (loadlab_panel.py) gets the same treatment: parse, then render against mock fixtures.
python3 -c "import re,sys; sys.path.insert(0,'$SRC'); import loadlab_panel; open('$S/loadlab.js','w').write(chr(10).join(re.findall(r'<script>(.*?)</script>', loadlab_panel.HTML, re.S)))"
node --check "$S/loadlab.js"
(cd "$SRC" && python3 loadlab_fixtures.py "$S/loadlab-fixtures.json")
node "$SRC/loadlab_check.js" "$S/loadlab-fixtures.json" "$S/loadlab.js" >/dev/null
# and against real finished runs captured from the engine, when the scratch dir holds them
[ -s "$S/loadlab-real.json" ] && node "$SRC/loadlab_check.js" "$S/loadlab-real.json" "$S/loadlab.js" >/dev/null
echo "loadlab render check ok"
tar --exclude='*.db' --exclude='__pycache__' --exclude='*.pyc' -czf "$S/benchkit.tgz" ascent benchloop.py benchboard.py loadlab_panel.py stress_cp.py
pt --profile prod sandbox cp "$S/benchkit.tgz" "$SB:/root/benchkit.tgz" >/dev/null
# [p]ython: the pattern must not match this exec's own shell command line
pt --profile prod sandbox exec "$SB" 'set -e
pkill -f "[p]ython3 -u benchboard.py" || true; [ "'"$MODE"'" = board ] || pkill -f "[p]ython3 -u benchloop.py" || true; sleep 1
rm -rf /root/kit.new && mkdir -p /root/kit.new && tar xzf /root/benchkit.tgz -C /root/kit.new
mv /root/kit.new/benchloop.py /root/kit.new/benchboard.py /root/kit.new/loadlab_panel.py /root/kit.new/stress_cp.py /root/kit.new/ascent/
rm -rf /root/kit && mv /root/kit.new /root/kit && echo "kit unpacked"'
[ -s "$S/.bench-admin-token" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'set -a; . /etc/platinum/control-plane.env; printf %s "$ADMIN_TOKEN"' > "$S/.bench-admin-token"
[ -s "$S/.bench-api-key" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'cat /root/bench-api-key' > "$S/.bench-api-key"
# The Load Lab engine's bearer token: a mode-600 file in the sandbox, read server-side by the
# panel's proxy; it never goes into the page or a process command line.
[ -s "$S/.loadlab-token" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'cat /etc/giga/loadlab.token 2>/dev/null' > "$S/.loadlab-token" || true
if [ -s "$S/.loadlab-token" ]; then
  pt --profile prod sandbox cp "$S/.loadlab-token" "$SB:/root/.loadlab-token" >/dev/null
  pt --profile prod sandbox exec "$SB" 'chmod 600 /root/.loadlab-token && echo "loadlab token in place"'
else
  echo "loadlab token not on the bench CP yet: the Load Lab page will say the engine token is missing" >&2
fi
python3 - "$S" "$MODE" "$@" <<'EOF'
import json, sys
S, mode, extra = sys.argv[1], sys.argv[2], sys.argv[3:]
tok = open(f"{S}/.bench-admin-token").read().strip()
key = open(f"{S}/.bench-api-key").read().strip()
pw = open(f"{S}/prod-panel-pass.txt").read().strip()
base = {"PYTHONPATH": "/root/kit/ascent", "BENCH_STATE": "/root/benchstate.json",
        "BENCH_LEDGER": "/root/benchruns.jsonl", "BENCH_KNEE": "/root/kneestate.json"}
bench = {"BENCH_API": "http://78.232.61.137:3000", "BENCH_API_KEY": key, "BENCH_ADMIN_TOKEN": tok,
         "BENCH_ALLOWED_HOSTS": "78.232.61.137", "BENCH_TEMPLATE": "pt-base"}
loop = {**base, "BENCH_MODE": "sim" if mode == "sim" else "live", "BENCH_PACE": "0.4",
        "BENCH_DB": "/root/benchloop.db" if mode == "sim" else "/root/benchloop-live.db"}
if mode in ("live", "knee"):
    loop.update(bench)
loop_cmd = "exec python3 -u benchloop.py knee" if mode == "knee" else "exec python3 -u benchloop.py"
for kv in extra:
    k, _, v = kv.partition("="); loop[k] = v
board = {**base, "BENCH_USER": "admin", "BENCH_PASS": pw, "PORT": "8080",
         "CP_URL": "http://78.232.61.137:3000", "BENCH_ADMIN_TOKEN": tok,
         "LOADLAB_URL": "http://78.232.61.137:8090/v1", "LOADLAB_TOKEN_FILE": "/root/.loadlab-token",
         "BENCH_FIDELITY_NOTE": "bench twin = EPYC 8024P (Zen 4c, same family as prod's 8434P), 8 cores nosmt, 64 GB, 2x NVMe RAID0 XFS, prod kernel 6.8.0-88, prod code. "
                                "Create latency was measured flat from 8 to 32 cores; the 32-core twin passed the prod fidelity gate 7/7 and this one matches its solo create (1.41-1.45 s vs 1.44-1.47 s). the twin's host is EMPTY, prod's carries hundreds of VMs, so twin numbers sit ~15-20% under prod's p50 and do not show prod's multi-second tail. "
                                "Spawn POLICY limits are lifted on the bench to expose capacity (prod: in-flight free 10/pro 25/enterprise 50, per-IP 5/s burst 20)."}
json.dump({"cmd": loop_cmd, "cwd": "/root/kit/ascent", "timeout_ms": 0, "env": loop},
          open(f"{S}/.proc-loop.json", "w"))
json.dump({"cmd": "exec python3 -u benchboard.py", "cwd": "/root/kit/ascent", "timeout_ms": 0, "env": board},
          open(f"{S}/.proc-board.json", "w"))
EOF
# The org write limit (429, 20/s) can refuse a start AFTER the old process was
# killed; a refused start must be retried, never reported as deployed.
start() {  # $1 = label, $2 = spec file
  for i in $(seq 1 30); do
    pid=$(pt --profile prod api POST "/v1/sandboxes/$SB/processes" -d @"$2" 2>/dev/null | grep -o '"pid": [0-9]*') && [ -n "$pid" ] && { echo "$1 $pid"; return 0; }
    sleep 3
  done
  echo "FAILED to start $1 after 30 tries" >&2; return 1
}
[ "$MODE" = "board" ] || start loop "$S/.proc-loop.json"
start board "$S/.proc-board.json"
rm -f "$S/.proc-loop.json" "$S/.proc-board.json"
echo "deployed mode=$MODE"
