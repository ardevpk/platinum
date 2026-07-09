#!/usr/bin/env python3
"""Reflect the Python SDK surface against packages/sdk-parity.json.
Prints one 'MISSING py <root>.<path>' line per gap; exits non-zero if any."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "packages", "sdk-py"))

import platinum  # noqa: E402

manifest = json.load(open(os.path.join(ROOT, "packages", "sdk-parity.json")))

client = platinum.Platinum(token="x", api_url="http://127.0.0.1:1")
sandbox = platinum.Sandbox(client, "sbx_x")
template = platinum.Template.from_image("scratch")
roots = {"client": client, "sandbox": sandbox, "template": template}

missing = []
for root, entries in manifest.items():
    if root.startswith("_"):
        continue
    for e in entries:
        cur = roots[root]
        for part in e["py"].split("."):
            if not hasattr(cur, part):
                missing.append(f"MISSING py {root}.{e['py']}")
                break
            cur = getattr(cur, part)

for m in missing:
    print(m)
print(f"python: {sum(len(v) for k, v in manifest.items() if not k.startswith('_')) - len(missing)} present, {len(missing)} missing")
sys.exit(1 if missing else 0)
