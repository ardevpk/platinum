#!/usr/bin/env python3
"""Print one metric from the current checkout's actual CAS materializer or decoder."""
import os
import re
import statistics
import subprocess
import sys
from pathlib import Path

scenario, metric = sys.argv[1:]
benchmarks = {
    "decode": "BenchmarkDecodeManifest",
    "prod-zero": "BenchmarkMaterializeProductionZeros/dataEvery0",
    "zero-hash": "BenchmarkZeroChunkSHA",
    "coalescing": "BenchmarkSparseCoalescing/dataEvery64",
    "serial-sparse": "BenchmarkSparseSerialAllocation/dataEvery64",
    **{n: "BenchmarkMaterializeSparse/dataEvery" + n for n in ("0", "64", "1")},
}
if scenario not in benchmarks:
    raise SystemExit("scenario must be 0, 64, 1, decode, prod-zero, zero-hash, coalescing, or serial-sparse")
benchmark = benchmarks[scenario]
units = {"ns": "ns/op", "cpu": "cpu-ns/op", "bytes": "B/op", "allocs": "allocs/op",
         "l1_reads": "l1-read/op", "coalesced": "coalesced/op", "s3_gets": "s3-get/op"}
unit = units[metric]
result = subprocess.run(
    ["go", "test", "./internal/cas", "-run", "^$", "-bench",
     "^" + benchmark + "$", "-benchtime=500ms", "-count=3"],
    cwd=Path.cwd() / "hosts/host-agent", capture_output=True, text=True,
    env={**os.environ, "GOMAXPROCS": "2"},
)
if result.returncode:
    sys.stderr.write(result.stdout + result.stderr)
    raise SystemExit(result.returncode)
values = []
for line in result.stdout.splitlines():
    parts = line.split()
    if parts and re.fullmatch(re.escape(benchmark) + r"-\d+", parts[0]):
        measurements = dict(zip(parts[3::2], parts[2::2]))
        if scenario == "serial-sparse" and any(
                float(measurements.get(field, "nan")) != 0
                for field in ("coalesced/op", "s3-get/op")):
            raise SystemExit("serial allocation fixture must be warm L1 without coalescing")
        if unit in measurements:
            values.append(float(measurements[unit]))
if len(values) != 3:
    sys.stderr.write(result.stdout + result.stderr)
    raise SystemExit("expected three complete benchmark observations")
print(statistics.median(values))
