#!/usr/bin/env python3
"""Print a native-Linux candidate/initial-reference CAS phase ratio.

Both sources use the same frozen benchmark, Go 1.22, architecture and filesystem.
Three source-order-alternating pairs measure the real materializer, including
its checks and fsync. This is a container phase comparison, not fleet proof.
"""
import io
import math
import platform
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

REFERENCE = "c9de7992b776f8a7b9ea64ab706f2bbf6da5e3e6"
scenario, metric = sys.argv[1:]
if scenario not in {"64", "1"}:
    raise SystemExit("scenario must be 64 (sparse) or 1 (dense)")
unit = {"cpu": "cpu-ns/op", "bytes": "B/op", "ns": "ns/op"}[metric]
architectures = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "amd64", "amd64": "amd64"}
arch = architectures.get(platform.machine().lower())
if arch is None:
    raise SystemExit("unsupported native architecture")
daemon_arch = subprocess.check_output(["docker", "info", "--format", "{{.Architecture}}"], text=True).strip().lower()
if architectures.get(daemon_arch) != arch:
    raise SystemExit("Docker daemon architecture differs; refusing emulated measurement")
root = Path.cwd()
benchmark = root / "hosts/host-agent/internal/cas/materialize_sparse_bench_test.go"
name = "BenchmarkMaterializeSparse/dataEvery" + scenario
pattern = "^BenchmarkMaterializeSparse$/^dataEvery" + scenario + "$"

def git(*args):
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True).stdout

with tempfile.TemporaryDirectory(prefix="platinum-cas-linux-") as temporary:
    snapshots = Path(temporary)
    for arm, revision in (("reference", REFERENCE), ("candidate", "HEAD")):
        destination = snapshots / arm
        destination.mkdir()
        archive = git("archive", "--format=tar", revision, "hosts/host-agent")
        with tarfile.open(fileobj=io.BytesIO(archive)) as source:
            source.extractall(destination, filter="data")
        # Identical instrumentation on both product revisions; never copy runtime code.
        shutil.copyfile(benchmark, destination / "hosts/host-agent/internal/cas" / benchmark.name)
    commands = ["set -eu", "printf 'ARCH '; go env GOARCH", "printf 'VERSION '; go env GOVERSION"]
    for arm in ("reference", "candidate"):
        commands += [f"cd /snapshots/{arm}/hosts/host-agent", f"go test -c -o /tmp/{arm}.test ./internal/cas"]
    for pair in range(3):
        order = ("reference", "candidate") if pair % 2 == 0 else ("candidate", "reference")
        for arm in order:
            commands += [f"printf 'PAIR {pair} {arm}\\n'", f"/tmp/{arm}.test -test.run='^$' -test.bench={shlex.quote(pattern)} -test.benchtime=500ms -test.count=1"]
    command = ["docker", "run", "--rm", "--platform", "linux/" + arch,
               "-e", "GOMAXPROCS=2", "-e", "GOFLAGS=-buildvcs=false",
               "-v", str(snapshots) + ":/snapshots:ro",
               "-v", f"platinum-climb-go122-{arch}-mods-20261030:/go/pkg/mod",
               "-v", f"platinum-climb-go122-{arch}-build-20261030:/root/.cache/go-build",
               "golang:1.22", "sh", "-c", "\n".join(commands)]
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode:
        sys.stderr.write(result.stdout + result.stderr)
        raise SystemExit(result.returncode)
    if f"ARCH {arch}\n" not in result.stdout or not re.search(r"^VERSION go1\.22(?:\.|$)", result.stdout, re.M):
        raise SystemExit("unexpected measured architecture or compiler")
    observations = {}
    current = None
    for line in result.stdout.splitlines():
        if line.startswith("PAIR "):
            _, pair, arm = line.split()
            current = (int(pair), arm)
            continue
        fields = line.split()
        if fields and re.fullmatch(re.escape(name) + r"-\d+", fields[0]):
            measurements = dict(zip(fields[3::2], fields[2::2]))
            value = float(measurements[unit])
            if current is None or current in observations or not math.isfinite(value) or value <= 0:
                raise SystemExit("invalid paired observation")
            observations[current] = value
    if len(observations) != 6:
        sys.stderr.write(result.stdout + result.stderr)
        raise SystemExit("expected three complete source pairs")
    ratios = [observations[(pair, "candidate")] / observations[(pair, "reference")] for pair in range(3)]
    print(statistics.median(ratios))
