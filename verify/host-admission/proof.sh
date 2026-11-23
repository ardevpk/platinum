#!/usr/bin/env bash
set -euo pipefail
. /workspace/bin/env.sh
root=$(pwd)
p="$root/hosts/host-agent/cmd/host-agent/climb_admission_cancel_proof_test.go"
test ! -e "$p"
cp verify/host-admission/snapshot_cancel_test.go.txt "$p"
trap 'rm -f "$p"' EXIT
cd hosts/host-agent
go test ./cmd/host-agent -run '^TestSnapshotFetchDeadlineLeavesHeavyQueueWithoutHolderRelease$' -count=1 -timeout 10s
