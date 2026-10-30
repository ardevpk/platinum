#!/usr/bin/env python3
"""Guard actual sparse restore allocation without scheduler-dependent sharing."""
import math
import subprocess
import sys

# Serial assembly makes every nonzero chunk own its L1 read. The all-zero
# production fixture independently guards manifest and default-zero overhead.
for scenario, limit in (("serial-sparse", 2_780_000), ("prod-zero", 1_600_000)):
    result = subprocess.run(
        [sys.executable, "verify/bench/cas-materialize-metric.py", scenario, "bytes"],
        check=True, capture_output=True, text=True,
    )
    value = float(result.stdout)
    print(f"{scenario} {value:.0f} B/op; ceiling {limit}", flush=True)
    if not math.isfinite(value) or value < 0 or value > limit:
        raise SystemExit(f"{scenario} allocation budget failed")
