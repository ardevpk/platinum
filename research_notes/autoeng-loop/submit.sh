#!/bin/sh
# Submit a candidate to the eval: build the host-agent of a git ref on the bench
# CP and queue it for rating (rate.py). Any producer can call this: a human, the
# Codex proposer, an agent swarm, a CI job.
#
#   sh submit.sh <git-ref> [--id ID] [--producer NAME] [--pr N] [--profile default|max] [--note TEXT] [KEY=VALUE ...]
#
# KEY=VALUE pairs are host-agent env for the candidate arm only (feature flags).
# Run from a checkout that can see the ref (fetch it first).
set -eu
CP=root@78.232.61.137
KEY=${BENCH_SSH_KEY:-$HOME/.ssh/pt_bench_ed25519}
REF=$1; shift
SHA=$(git rev-parse --verify "$REF^{commit}")
ID=""; PRODUCER=${USER:-human}; PR=null; PROFILE=default; NOTE=""; ENV=""
while [ $# -gt 0 ]; do
  case "$1" in
    --id) ID=$2; shift 2;;
    --producer) PRODUCER=$2; shift 2;;
    --pr) PR=$2; shift 2;;
    --profile) PROFILE=$2; shift 2;;
    --note) NOTE=$2; shift 2;;
    *=*) ENV="$ENV $1"; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
[ -n "$ID" ] || ID=$(printf '%s-%s' "$(echo "$REF" | tr 'A-Z/' 'a-z-' | tr -cd 'a-z0-9.-' | cut -c1-40)" "$(echo "$SHA" | cut -c1-7)")
SPEC=$(python3 - "$ID" "$REF" "$SHA" "$PRODUCER" "$PR" "$PROFILE" "$NOTE" $ENV <<'PY'
import json, sys
i, ref, sha, prod, pr, prof, note, *env = sys.argv[1:]
print(json.dumps({"id": i, "ref": ref, "sha": sha, "producer": prod, "pr": None if pr == "null" else int(pr),
                  "profile": prof, "note": note or None, "binary": f"/root/cand/{i}/host-agent",
                  "env": dict(kv.split("=", 1) for kv in env)}))
PY
)
echo "building $REF ($SHA) as candidate $ID on the bench CP"
git archive "$SHA" hosts/host-agent | gzip -1 | ssh -i "$KEY" -o BatchMode=yes "$CP" "set -e
rm -rf /root/cand/$ID && mkdir -p /root/cand/$ID/src && tar -xzf - -C /root/cand/$ID/src
cd /root/cand/$ID/src/hosts/host-agent && GOFLAGS=-mod=mod GOTOOLCHAIN=local go build -o /root/cand/$ID/host-agent ./cmd/host-agent
rm -rf /root/cand/$ID/src && cd /root && go clean -cache && echo built"
printf '%s\n' "$SPEC" | ssh -i "$KEY" -o BatchMode=yes "$CP" "set -e
mkdir -p /var/lib/bench-suite/queue && cat > /var/lib/bench-suite/queue/\$(date -u +%Y%m%dT%H%M%S)-$ID.json
cd /opt/bench-suite && python3 rate.py rebuild && echo queued $ID"
