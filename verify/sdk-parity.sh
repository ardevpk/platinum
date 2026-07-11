#!/usr/bin/env bash
# sdk-parity.sh — enforce that the TypeScript and Python SDKs expose the same
# operations. Reflects both clients against packages/sdk-parity.json and fails
# if either is missing an entry. No network / running control plane needed.
#
#   ./verify/sdk-parity.sh
#
# Add a method to one SDK and forget the other → this reds. Add a new operation
# to sdk-parity.json → both SDKs must implement it. That is the whole point.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
cd "$ROOT"

rc=0

echo "── Python surface ──"
if python3 "$HERE/_parity_py.py"; then :; else rc=1; fi

echo
echo "── TypeScript surface ──"
if bun "$HERE/_parity_ts.ts"; then :; else rc=1; fi

echo
if [ "$rc" -eq 0 ]; then
  echo "✓ SDK parity: TS and Python expose the same surface"
else
  echo "✗ SDK parity FAILED — see MISSING lines above"
fi
exit $rc
