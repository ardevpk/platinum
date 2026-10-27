#!/bin/bash
# Upgrade the owned PR benchmark worker/producer to one exact source (new release + new epoch).
# Runs ON the bench CP. The source tar is /root/lane-roll/<sha12>/tree.tar from lane-roll.sh.
# usage: upgrade-worker.sh <sha> <want-sha256> <prev-sha> <prev-sha256>
set -euo pipefail
SHA=$1; WANT=$2; PREV_SHA=$3; PREV_WANT=$4
[[ "$SHA" =~ ^[0-9a-f]{40}$ && "$WANT" =~ ^[0-9a-f]{64}$ && "$PREV_SHA" =~ ^[0-9a-f]{40}$ && "$PREV_WANT" =~ ^[0-9a-f]{64}$ ]]
STAGE=/root/pr-bench-install/$SHA
RELEASE=/opt/platinum-pr-bench/releases/$SHA
SDK=/opt/platinum-pr-bench/sdk-60d0924f1a5f
EPOCH=/var/lib/giga/pr-bench/epochs/$SHA
install -d -m0700 "$STAGE"
if [ ! -s "$STAGE/trusted-source.tar.gz" ]; then
  gzip -n -9 -c "/root/lane-roll/${SHA:0:12}/tree.tar" > "$STAGE/trusted-source.tar.gz.tmp"
  mv "$STAGE/trusted-source.tar.gz.tmp" "$STAGE/trusted-source.tar.gz"
fi
ACTUAL=$(gzip -dc "$STAGE/trusted-source.tar.gz" | sha256sum | cut -d' ' -f1)
[ "$ACTUAL" = "$WANT" ] || { echo "source hash $ACTUAL != $WANT"; exit 1; }
[ ! -e "$RELEASE" ] && [ ! -e "$EPOCH" ]
python3 - "$SHA" "$WANT" "$STAGE" <<'PY'
import json, sys, pathlib
sha, want, stage = sys.argv[1], sys.argv[2], pathlib.Path(sys.argv[3])
cfg = json.loads(pathlib.Path("/etc/giga/pr-benchmark.json").read_text())
cfg.update(source_sha256=want, loadlab_root=f"/var/lib/giga/pr-bench/epochs/{sha}/loadlab")
(stage / "pr-benchmark.json").write_text(json.dumps(cfg, indent=2) + "\n")
env = pathlib.Path("/etc/giga/pr-benchmark-api.env").read_text().splitlines()
repl = {"PR_BENCH_SOURCE_ROOT": f"/opt/platinum-pr-bench/releases/{sha}",
        "GIGA_LOADLAB_DIR": f"/var/lib/giga/pr-bench/epochs/{sha}/loadlab", "GIGA_SOURCE_SHA256": want}
out = [f"{k}={repl[k]}" if (k := line.split("=", 1)[0]) in repl else line for line in env]
(stage / "pr-benchmark-api.env").write_text("\n".join(out) + "\n")
PY
chmod 600 "$STAGE"/*.json "$STAGE"/*.env
/usr/bin/python3 - "$STAGE" "$SDK" "$PREV_SHA" "$PREV_WANT" <<'PY'
import json, pathlib, subprocess, sys
stage, sdk = map(pathlib.Path, sys.argv[1:3])
prev_sha, prev_want = sys.argv[3:5]
config = json.loads(pathlib.Path('/etc/giga/pr-benchmark.json').read_text())
assert config['source_sha256'] == prev_want
assert config['loadlab_root'] == f'/var/lib/giga/pr-bench/epochs/{prev_sha}/loadlab'
assert pathlib.Path(config['source_root']).resolve() == pathlib.Path(f'/opt/platinum-pr-bench/releases/{prev_sha}')
for directory in pathlib.Path(config['root']).glob('pr-*'):
    state = json.loads((directory / 'status.json').read_text())['state']
    active = subprocess.run(['systemctl', 'is-active', 'platinum-pr-bench-' + directory.name + '.service'],
                            capture_output=True, text=True, timeout=10).stdout.strip()
    assert state == 'finished' or active not in {'active', 'activating', 'deactivating'}, 'An owned coordinator is still live'
rows = 0
for directory in pathlib.Path(config['loadlab_root']).glob('ll-*'):
    status = json.loads((directory / 'status.json').read_text()); recovery = status.get('after_exit') or {}
    assert status.get('state') in {'done', 'failed', 'stopped'}, 'An owned run is not terminal'
    if status.get('started'):
        assert recovery.get('done') is True and recovery.get('leaked') == 0, f'{directory.name}: recovery not proved clean'
    active = subprocess.run(['systemctl', 'is-active', 'giga-loadlab-' + directory.name + '.service'],
                            capture_output=True, text=True, timeout=10).stdout.strip()
    assert active not in {'active', 'activating', 'deactivating'}, 'An owned workload unit is still active'
    rows += 1
manifest = json.loads((sdk / 'snapshot-manifest.json').read_text()); assert manifest['sdk_dir'] == str(sdk)
next_config = json.loads((stage / 'pr-benchmark.json').read_text())
assert set(next_config) == set(config)
assert all(next_config[k] == config[k] for k in config if k not in {'source_sha256', 'loadlab_root'})
print(json.dumps({'guard': 'owned_bridge_only', 'retained_terminal_runs': rows}))
PY
mkdir "$RELEASE"
tar -xzf "$STAGE/trusted-source.tar.gz" -C "$RELEASE"
cmp /etc/systemd/system/giga-pr-benchmark.service "$RELEASE/verify/giga/deploy/giga-pr-benchmark.service"
install -d -m0700 /var/lib/giga/pr-bench/epochs "$EPOCH" "$EPOCH/loadlab"
cp --preserve=all /etc/giga/pr-benchmark.json "$STAGE/previous-pr-benchmark.json"
cp --preserve=all /etc/giga/pr-benchmark-api.env "$STAGE/previous-pr-benchmark-api.env"
ln -s "$RELEASE" "/opt/platinum-pr-bench/current-next-$SHA"
systemctl stop giga-pr-benchmark.service
install -m0600 "$STAGE/pr-benchmark.json" /etc/giga/pr-benchmark.json
install -m0600 "$STAGE/pr-benchmark-api.env" /etc/giga/pr-benchmark-api.env
mv -T "/opt/platinum-pr-bench/current-next-$SHA" /opt/platinum-pr-bench/current
systemctl start giga-pr-benchmark.service
for _ in $(seq 1 30); do systemctl is-active --quiet giga-pr-benchmark.service && break; sleep 1; done
systemctl is-active giga-pr-benchmark.service
printf 'OWNED_BRIDGE_UPGRADED source=%s source_sha256=%s epoch=%s\n' "$SHA" "$WANT" "$EPOCH"
