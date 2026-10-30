#!/usr/bin/env python3
"""Print one metric from the current checkout's actual CAS materializer."""
import re
import statistics
import subprocess
import sys
from pathlib import Path

scenario, metric = sys.argv[1:]
if scenario not in {"0", "64", "1"}:
    raise SystemExit("scenario must be 0, 64, or 1")
columns = {"ns": (2, "ns/op"), "bytes": (4, "B/op"), "allocs": (6, "allocs/op")}
index, unit = columns[metric]
result = subprocess.run(
    ["go", "test", "./internal/cas", "-run", "^$", "-bench",
     "^BenchmarkMaterializeSparse/dataEvery" + scenario + "$", "-benchtime=10x", "-count=3"],
    cwd=Path.cwd() / "hosts/host-agent", capture_output=True, text=True,
)
if result.returncode:
    sys.stderr.write(result.stdout + result.stderr)
    raise SystemExit(result.returncode)
values = []
for line in result.stdout.splitlines():
    parts = line.split()
    if (len(parts) == 8 and re.fullmatch(r"BenchmarkMaterializeSparse/dataEvery" + scenario + r"-\d+", parts[0])
            and parts[index + 1] == unit):
        values.append(float(parts[index]))
if len(values) != 3:
    sys.stderr.write(result.stdout + result.stderr)
    raise SystemExit("expected three complete benchmark observations")
print(statistics.median(values))
