#!/usr/bin/env bash
# Benchmark harness for template-from-docker.sh — captures per-step timings
# (PT_PROFILE markers) across a set of images, N repeats each, and writes a
# tab-separated raw log + a median summary. Throwaway template names; cleans up.
#
# Usage:
#   sudo bench-template-build.sh [--repeats N] [--script PATH] [--label TAG] \
#        [--trim] [img ...]
#
#   --script PATH   build script to exercise (default: the instrumented copy)
#   --label  TAG    tag for the output files (e.g. baseline | trim)
#   --repeats N     builds per image (default 2; repeat>=2 has a warm podman pull)
#   --trim          export PT_STEP3_TRIM=1 for the run (used in the A/B phase)
#
# Output: /tmp/pt-bench-<label>.tsv  (cols: label image repeat status sec step)
set -uo pipefail   # deliberately NOT -e: a failed build must not abort the matrix

REPEATS=2
SCRIPT="/tmp/tfd-instrumented.sh"
LABEL="baseline"
TRIM=0
IMAGES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repeats) REPEATS="$2"; shift 2;;
    --script)  SCRIPT="$2"; shift 2;;
    --label)   LABEL="$2"; shift 2;;
    --trim)    TRIM=1; shift;;
    *)         IMAGES+=("$1"); shift;;
  esac
done
[ "${#IMAGES[@]}" -gt 0 ] || IMAGES=(alpine:3.19 debian:12 ubuntu:22.04 python:3.12-slim node:22 fedora:40)

OUT="/tmp/pt-bench-${LABEL}.tsv"
: > "$OUT"
printf '# label=%s script=%s trim=%s repeats=%s host=%s kernel=%s %s\n' \
  "$LABEL" "$SCRIPT" "$TRIM" "$REPEATS" "$(hostname)" "$(uname -r)" "$(date -u +%FT%TZ)"
echo "# load at start: $(uptime)"

for img in "${IMAGES[@]}"; do
  safe=$(printf '%s' "$img" | tr '/:.+' '____')
  for r in $(seq 1 "$REPEATS"); do
    name="bench-${safe}-${r}"
    echo ">>> [$LABEL] $img  repeat $r  → $name"
    errf=$(mktemp)
    t0=$(date +%s.%N)
    if PT_PROFILE=1 PT_STEP3_TRIM="$TRIM" timeout "${PT_BUILD_TIMEOUT:-600}" bash "$SCRIPT" "$img" "$name" --size-mb auto >/dev/null 2>"$errf"; then
      status=ok
    else
      status=FAIL
      echo "    !! build FAILED — tail of stderr:"; tail -4 "$errf" | sed 's/^/    /'
    fi
    t1=$(date +%s.%N)
    # per-step markers
    awk -v L="$LABEL" -v I="$img" -v R="$r" -v S="$status" -F'\t' \
      '$1=="PT_PROFILE" && $2=="step"  {printf "%s\t%s\t%s\t%s\t%s\t%s\n", L,I,R,S,$3,$4}
       $1=="PT_PROFILE" && $2=="total" {printf "%s\t%s\t%s\t%s\t%s\t%s\n", L,I,R,S,$3,"TOTAL(script)"}' \
      "$errf" >> "$OUT"
    # wall clock measured by the harness (includes process spawn overhead)
    awk -v L="$LABEL" -v I="$img" -v R="$r" -v S="$status" -v a="$t0" -v b="$t1" \
      'BEGIN{printf "%s\t%s\t%s\t%s\t%.3f\t%s\n", L,I,R,S,b-a,"WALL"}' >> "$OUT"
    rm -rf "/var/platinum/data/templates/$name" "$errf"
  done
done

echo ""
echo "=== RAW ($OUT) ==="
cat "$OUT"

echo ""
echo "=== MEDIAN per step (status=ok only) ==="
# median of sec for each (image, step), printed grouped by image
awk -F'\t' '$4=="ok"{key=$2"\t"$6; vals[key]=vals[key] $5 ","}
END{
  for (k in vals){
    delete b; c=0
    n=split(vals[k], a, ",")
    for(i=1;i<=n;i++) if(a[i]!=""){b[++c]=a[i]+0}
    if(c>0){
      for(i=1;i<=c;i++) for(j=i+1;j<=c;j++) if(b[j]<b[i]){t=b[i];b[i]=b[j];b[j]=t}
      if(c%2) med=b[(c+1)/2]; else med=(b[c/2]+b[c/2+1])/2
      printf "%.3f\t%s\n", med, k
    }
  }
}' "$OUT" | sort -t$'\t' -k2,2 -k1,1nr
