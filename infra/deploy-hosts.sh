#!/usr/bin/env bash
# Roll the latest /opt/platinum/ + dist/{host,invm}-agent onto every host.
# Run from the operator's laptop AFTER `infra/deploy-bundle.sh` has updated
# the CP — this is the second half of a full code roll.
#
# Why this is separate from deploy-bundle.sh:
#   - deploy-bundle.sh syncs to the CP only.
#   - Anything the host runs locally — template-from-docker.sh,
#     /var/dnah/data/builds/invm-agent — needs a separate push.
#   - Without this, fixes like "/tmp tmpfs in dnah-init" sit dormant on CP
#     while every template rebuild bakes the OLD wrapper.
#
# Why rsync from the operator's laptop (not from CP):
#   - The operator's ~/.ssh/config has aliases (`dnah-h1`, `dnah-h2`, …)
#     with the right IdentityFile per host. CP→host SSH isn't wired up.
#   - The CP also doesn't have the latest dirty bits an operator may want
#     to test before merging; rsync from their working tree is the canonical
#     "this is what's on prod" check.
#
# Usage:
#   infra/deploy-hosts.sh                    # every host alias matching dnah-h*
#   infra/deploy-hosts.sh dnah-h1 dnah-h2    # explicit subset
#
# Resolution:
#   - With no args: discovers from `~/.ssh/config` (any Host alias matching
#     ^dnah-h[0-9]+$).
#   - With args: uses them as ssh aliases verbatim.
#
# Idempotent. Re-running on an up-to-date host is a fast rsync no-op.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn(){ printf "\033[33m! %s\033[0m\n" "$*"; }

# Canonical prod fleet. The no-arg default rolls EVERY production host. This used
# to grep ~/.ssh/config for ^Host dnah-h[0-9]+, which SILENTLY SKIPPED waw-3 (it
# has no dnah-h* alias) — leaving it on stale code with zero warning. Keep this
# list in sync when hosts are added/removed; passing explicit args overrides it.
FLEET=(dnah-h1 dnah-h2 waw-3)
if [ "$#" -gt 0 ]; then
  HOSTS=("$@")
else
  HOSTS=("${FLEET[@]}")
fi
[ "${#HOSTS[@]}" -gt 0 ] || { echo "no hosts to roll"; exit 1; }
# Loud sanity check: if rolling the default fleet, make sure waw-3 is in it (the
# historical silent-skip). A missing waw-3 means a partial fleet — refuse quietly
# rolling on without it unless the caller explicitly chose a subset.
if [ "$#" -eq 0 ] && ! printf '%s\n' "${HOSTS[@]}" | grep -qx 'waw-3'; then
  warn "default fleet does not include waw-3 — it would be left on stale code (the old silent-skip bug). Add it to FLEET."
fi
log "rolling ${#HOSTS[@]} host(s): ${HOSTS[*]}"

# Pre-flight: dist binaries must be the linux/amd64 ones that
# deploy-bundle.sh built. If they're missing or wrong-arch, refuse —
# shipping a Darwin binary to a Linux host is the kind of silent failure
# we want loud.
[ -x dist/host-agent ] && [ -x dist/invm-agent ] \
  || { echo "dist/{host,invm}-agent missing — run infra/deploy-bundle.sh first"; exit 2; }
file dist/host-agent | grep -q "ELF.*x86-64" \
  || { echo "dist/host-agent is not linux/amd64 — run infra/deploy-bundle.sh first"; exit 2; }

# Roll one host at a time, HEALTH-GATED and ABORT-ON-FAILURE. The invariant a
# host-agent restart must preserve: it does NOT kill running VMs (KillMode=process
# + cloud-hypervisor in its own systemd-run scope) and the agent re-adopts them
# on boot (recoverRunningVMs). So after each restart we verify, from the host:
#   1. host-agent is active,
#   2. the live cloud-hypervisor process count did not collapse (a drop means the
#      restart killed VMs — systemd-run/KillMode misconfigured: STOP, don't roll on),
#   3. the agent logged "recovered N in-flight VMs" (re-adoption ran → exec/file
#      ops work again).
# Any host that fails the gate ABORTS the whole roll — we never proceed to the
# next host on a bad one (old behaviour warned and continued, spreading a broken
# build across the fleet).
abort() { warn "$*"; echo; echo "✗ ABORTING roll — fleet left partially rolled; investigate before continuing."; exit 1; }

for H in "${HOSTS[@]}"; do
  echo "▶▶ $H"
  rsync -aqz --delete \
    --exclude '.git/' \
    --exclude 'node_modules/' \
    --exclude 'apps/web/.next/' \
    --exclude '*.log' \
    --exclude 'reports/' \
    --exclude 'verify/' \
    "$REPO_ROOT/" "$H:/tmp/pt-staging/" \
    || abort "$H rsync FAILED"
  ssh "$H" "
    set -e
    sudo rsync -aq \
      --filter='protect node_modules' \
      --filter='protect dist' \
      /tmp/pt-staging/ /opt/platinum/
    # Install from /tmp/pt-staging/dist, NOT /opt/platinum/dist. The rsync
    # above carries --filter='protect dist' (to avoid wiping host-side dist
    # cruft), which also means /opt/platinum/dist stays at whatever was
    # there last — the freshly-built laptop binaries land in /tmp/pt-staging
    # only. Reading from there is the only way the new binaries actually
    # ship to the host.
    if [ -s /tmp/pt-staging/dist/invm-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/invm-agent /var/dnah/data/builds/invm-agent
    fi
    # Static RX-stall keepalive — template builds bake it into every rootfs
    # (template-from-docker.sh), freeing the keepalive from its python3
    # dependency. Optional: older bundles don't carry it.
    if [ -s /tmp/pt-staging/dist/dnah-ka ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/dnah-ka /var/dnah/data/builds/dnah-ka
    fi
    # The systemd unit ExecStart=/usr/local/bin/host-agent — must refresh
    # in lockstep with the source tree under /opt/platinum, otherwise the
    # running daemon stays on an older build (silent drift) while every
    # template rebuild bakes the new invm-agent into the rootfs.
    if [ -s /tmp/pt-staging/dist/host-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/host-agent /usr/local/bin/host-agent
    fi
    # Loud assertion: the tmpfs fix is actually present in the template
    # build scripts. If count==0 this host will bake the old wrapper.
    tmpfs_a=\$(sudo grep -c 'mount -t tmpfs -o size=50' /opt/platinum/infra/scripts/template-from-docker.sh)
    tmpfs_b=\$(sudo grep -c 'mount -t tmpfs -o size=50' /opt/platinum/infra/scripts/build-guest-rootfs.sh)
    echo \"    tmpfs in template-from-docker.sh: \$tmpfs_a\"
    echo \"    tmpfs in build-guest-rootfs.sh:  \$tmpfs_b\"
    # HARD gate: the PR#15 builder fix must be on this host. Without the
    # chroot kernel-fs mounts, apt cannot run gpgv and silently ships
    # debian-family templates with no ip/insmod; without the dep gate,
    # ANY silent install failure ships a broken template. A host left on
    # the old script keeps manufacturing broken templates — fail the roll.
    kfs=\$(sudo grep -c 'mount_chroot_kfs' /opt/platinum/infra/scripts/template-from-docker.sh)
    dgate=\$(sudo grep -c 'PT_DEP_GATE' /opt/platinum/infra/scripts/template-from-docker.sh)
    echo \"    builder fix markers: chroot-mounts=\$kfs dep-gate=\$dgate\"
    if [ \"\$kfs\" -lt 2 ] || [ \"\$dgate\" -lt 1 ]; then
      echo \"    GATE FAIL: synced template-from-docker.sh is missing the chroot-mounts/dep-gate fix (PR#15)\"; exit 14
    fi
    sudo rm -rf /tmp/pt-staging

    # ── health-gated restart ──────────────────────────────────────────────
    pre_ch=\$(pgrep -cf cloud-hypervisor || echo 0)
    restart_epoch=\$(date +%s)
    sudo systemctl restart platinum-host-agent
    # Wait up to 20s for the unit to come back active (Bun-free Go binary is
    # fast, but recovery probes each VM's api.sock with a 2s timeout).
    for i in \$(seq 1 20); do
      sudo systemctl is-active --quiet platinum-host-agent && break
      sleep 1
    done
    if ! sudo systemctl is-active --quiet platinum-host-agent; then
      echo \"    GATE FAIL: host-agent not active after restart\"; exit 11
    fi
    sleep 4   # let recoverRunningVMs() finish and log
    post_ch=\$(pgrep -cf cloud-hypervisor || echo 0)
    # recoverRunningVMs() re-scans /var/dnah/data/vms/sbx_*/api.sock and re-adopts
    # every LIVE session VM; its count is authoritative. Detect that the recovery
    # actually RAN (line present) vs crashed (line absent) — separately from the
    # count. recovered=0 is VALID: the host had no running session VMs (idle, or
    # the live cloud-hypervisor procs were transient builders/forks — pre_ch
    # counts ALL cloud-hypervisor procs, which is why the old 'recovered>=1'
    # check false-failed an idle/builder-only host).
    rec_line=\$(journalctl -u platinum-host-agent --since \"@\$restart_epoch\" --no-pager 2>/dev/null \
      | grep -oE 'recovered [0-9]+ in-flight VMs' | tail -1)
    recovered=\$(echo \"\$rec_line\" | grep -oE '[0-9]+' | head -1); recovered=\${recovered:-?}
    echo \"    health: pre_ch=\$pre_ch post_ch=\$post_ch recovered=\$recovered\"
    # HARD: recovery must have COMPLETED (a crash mid-recovery = broken agent).
    if [ -z \"\$rec_line\" ]; then
      echo \"    GATE FAIL: agent never logged VM recovery after restart (recoverRunningVMs crashed?)\"; exit 13
    fi
    # HARD: catastrophic-kill guard — a restart must NOT kill running VMs
    # (KillMode=process + per-VM systemd scope guarantee this). Tolerate ±1
    # organic builder churn; a collapse means VMs died.
    if [ \"\$pre_ch\" -gt 0 ] && [ \"\$post_ch\" -lt \"\$((pre_ch - 1))\" ]; then
      echo \"    GATE FAIL: VM count collapsed \$pre_ch→\$post_ch — restart KILLED VMs (check KillMode=process / dnah-vms.slice)\"; exit 12
    fi
    echo \"    GATE PASS: host-agent active, recovery ran (re-adopted \$recovered session VM(s)), \$post_ch CH proc(s) intact\"
  " || abort "$H failed health gate (ssh/gate exit non-zero)"
  ok "$H rolled and gated healthy"
  echo
done

ok "deploy-hosts.sh complete — all hosts rolled and passed the health gate"
