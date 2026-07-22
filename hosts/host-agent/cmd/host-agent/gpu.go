package main

// VFIO GPU pool. We detect VFIO-bound GPUs at host-agent startup and
// hand them out one-shot to sandboxes via Cloud Hypervisor's `--device
// path=/sys/bus/pci/devices/<BDF>,iommu=on`. Atomic all-or-nothing
// claim (claimGPUs) so concurrent spawns don't deadlock on partial
// reservations.
//
// State:
//   gpuPool          — every BDF we ever offer (immutable after startup)
//   gpuInUse         — which BDF is currently assigned (BDF → sandboxId)
//   vmGpuAssignments — reverse map for cleanup (sandboxId → []BDF)
//   gpuConflicts     — BDFs two sandboxes both claim; quarantined out of the pool
//   <jailDir>/gpus.json — the durable per-sandbox marker of the BDFs it holds.
//
// The three maps are process memory only, so a host-agent restart used to
// forget every reservation and claimGPUs re-offered a device a live (or
// paused) VM was still holding. The marker is the durable copy: written at
// claim time, re-adopted by recoverGPUReservations at startup, removed at
// release. It lives in the jail dir, so a pause (which deliberately keeps the
// reservation) keeps it and a real stop removes it with the dir.
//
// Set GPU_PCIS env at startup to override auto-detection (useful for
// testing or for hosts where some VFIO devices should stay reserved).

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var (
	gpuPoolMu          sync.Mutex
	gpuPool            []string              // detected at startup, set in main via initGPUPool
	gpuInUse           = map[string]string{} // BDF -> sandboxID
	gpuConflicts       = map[string][]string{}
	vmGpuAssignmentsMu sync.Mutex
	vmGpuAssignments   = map[string][]string{} // sandboxID -> []BDF
)

func initGPUPool() { gpuPoolMu.Lock(); gpuPool = detectGPUs(); gpuPoolMu.Unlock() }

func claimGPUs(sandboxID string, n int) []string {
	gpuPoolMu.Lock()
	defer gpuPoolMu.Unlock()
	out := []string{}
	for _, bdf := range gpuPool {
		if _, used := gpuInUse[bdf]; used {
			continue
		}
		if _, bad := gpuConflicts[bdf]; bad {
			// Double-claimed after a restart: nobody gets it until an
			// operator resolves the duplicate and restarts the agent.
			continue
		}
		out = append(out, bdf)
		if len(out) == n {
			break
		}
	}
	// Atomic all-or-nothing: previous code returned a partial set of GPUs
	// already marked in gpuInUse, then the caller's "did we
	// get N?" check ran a separate releaseGPUs(out) — but in the window
	// between the partial mark and the release, a concurrent claim saw
	// those BDFs as in-use and got nothing. Either claim ALL n, or claim
	// NONE so concurrent callers see a consistent view.
	if len(out) < n {
		return nil
	}
	for _, bdf := range out {
		gpuInUse[bdf] = sandboxID
	}
	return out
}

// gpuMarkerPath is the on-disk record of which VFIO BDFs a sandbox holds.
// It lives in the jail dir, so it survives a host-agent restart AND a pause
// (teardownVM keepDisk keeps the dir and deliberately keeps the reservation),
// and it is removed with the dir on a real stop.
func gpuMarkerPath(sandboxID string) string {
	return filepath.Join(dataRoot, "vms", sandboxID, "gpus.json")
}

// safeSandboxID rejects ids that would escape <dataRoot>/vms, mirroring
// removeSandboxLocalArtifacts.
func safeSandboxID(sandboxID string) bool {
	return sandboxID != "" && !strings.Contains(sandboxID, "/") && !strings.Contains(sandboxID, "\\")
}

func writeGPUMarker(sandboxID string, bdfs []string) {
	if !safeSandboxID(sandboxID) || len(bdfs) == 0 {
		return
	}
	b, err := json.Marshal(bdfs)
	if err != nil {
		log.Printf("[gpu] marshal marker for %s: %v", sandboxID, err)
		return
	}
	if err := os.WriteFile(gpuMarkerPath(sandboxID), b, 0o644); err != nil {
		// Never fatal: a missing marker only costs us the reservation across
		// a restart, which is the pre-existing behaviour.
		log.Printf("[gpu] write marker for %s: %v", sandboxID, err)
	}
}

// readGPUMarker returns the BDFs recorded for a sandbox, or nil. Any error
// (missing, empty, malformed) yields nil: a bad marker must never poison the
// pool or panic the agent.
func readGPUMarker(sandboxID string) []string {
	if !safeSandboxID(sandboxID) {
		return nil
	}
	b, err := os.ReadFile(gpuMarkerPath(sandboxID))
	if err != nil {
		return nil
	}
	var bdfs []string
	if err := json.Unmarshal(b, &bdfs); err != nil {
		log.Printf("[gpu] malformed marker for %s: %v", sandboxID, err)
		return nil
	}
	out := []string{}
	for _, bdf := range bdfs {
		if isBDF(bdf) {
			out = append(out, bdf)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func clearGPUMarker(sandboxID string) {
	if !safeSandboxID(sandboxID) {
		return
	}
	_ = os.Remove(gpuMarkerPath(sandboxID))
}

// adoptGPUs re-reserves BDFs a sandbox already holds, after a host-agent
// restart lost the in-memory maps. Idempotent for the same owner. A BDF
// claimed by two different sandboxes cannot be resolved automatically, so it
// is quarantined out of the schedulable pool and reported.
//
// Lock order is load-bearing: vmGpuAssignmentsMu first, then gpuPoolMu. That
// matches every existing nested site (the release blocks call releaseGPUs,
// which takes gpuPoolMu, while holding vmGpuAssignmentsMu). Reversing it here
// would be an AB-BA deadlock that wedges the whole agent.
func adoptGPUs(sandboxID string, bdfs []string) {
	if len(bdfs) == 0 || !safeSandboxID(sandboxID) {
		return
	}
	var mine, conflicted []string
	vmGpuAssignmentsMu.Lock()
	gpuPoolMu.Lock()
	for _, bdf := range bdfs {
		owner, held := gpuInUse[bdf]
		switch {
		case !held:
			gpuInUse[bdf] = sandboxID
			mine = append(mine, bdf)
		case owner == sandboxID:
			mine = append(mine, bdf) // idempotent re-adopt, not a conflict
		default:
			// Do NOT steal and do NOT rebind: a live tenant may be using it.
			gpuConflicts[bdf] = append(gpuConflicts[bdf], owner, sandboxID)
			conflicted = append(conflicted, bdf)
		}
	}
	if len(mine) > 0 {
		vmGpuAssignments[sandboxID] = mine
	}
	gpuPoolMu.Unlock()
	vmGpuAssignmentsMu.Unlock()

	// Log and report outside both locks: captureErr does network I/O.
	if len(mine) > 0 {
		log.Printf("[gpu] adopted %v for %s", mine, sandboxID)
	}
	for _, bdf := range conflicted {
		log.Printf("[gpu] CONFLICT: %s claimed by more than one sandbox, removed from the schedulable pool until the agent restarts", bdf)
		captureErr(fmt.Errorf("gpu bdf %s double-claimed", bdf), "gpu-adopt-conflict",
			map[string]string{"bdf": bdf, "sandbox": sandboxID})
	}
}

// recoverGPUReservations re-reserves every BDF recorded on disk. Runs once at
// startup, after initGPUPool and before pollLoop accepts any command, so no
// spawn can be handed a device a live or paused VM holds. It scans ALL jail
// dirs, not just the ones with a live api.sock: a paused box keeps its GPU
// (teardownVM keepDisk skips the release) and has no api.sock, so it is
// invisible to recoverRunningVMs.
func recoverGPUReservations() {
	entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil {
		return
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "sbx_") {
			continue
		}
		if bdfs := readGPUMarker(e.Name()); len(bdfs) > 0 {
			adoptGPUs(e.Name(), bdfs)
			n++
		}
	}
	if n > 0 {
		log.Printf("[gpu] recovered GPU reservations for %d sandboxes from disk", n)
	}
}

func releaseGPUs(bdfs []string) {
	gpuPoolMu.Lock()
	for _, bdf := range bdfs {
		delete(gpuInUse, bdf)
	}
	gpuPoolMu.Unlock()
	// Rebind each GPU to vfio-pci so any dangling CUDA context from an
	// ungracefully killed sandbox (CH SIGKILL, kernel panic, OOM) gets
	// cleared. Without this, the next sandbox claiming the same BDF hits
	// NVRM Xid 140 ("uncorrectable ECC") on init — actually a stale BAR
	// mapping from the previous context. Fast: unbind/bind take <200 ms
	// per device and the BDF is already out of gpuInUse so a concurrent
	// claim can't race onto a half-bound device.
	for _, bdf := range bdfs {
		go rebindVfioPci(bdf)
	}
}

// rebindVfioPci unbinds the device from vfio-pci and immediately rebinds it.
// Resets the device state without needing a host reboot. Idempotent + safe
// even if the device was already in a clean state.
func rebindVfioPci(bdf string) {
	for _, path := range []string{
		"/sys/bus/pci/drivers/vfio-pci/unbind",
		"/sys/bus/pci/drivers/vfio-pci/bind",
	} {
		if err := os.WriteFile(path, []byte(bdf), 0); err != nil {
			// EBUSY on unbind = device already detached; ENODEV on bind = race
			// with a concurrent driver-init. Either way log + carry on; the
			// next claim will pick a different free BDF or refuse.
			log.Printf("[gpu-rebind] %s %s: %v", path, bdf, err)
		}
		time.Sleep(150 * time.Millisecond)
	}
}

// detectGPUs returns a list of PCI BDFs (e.g. "0000:01:00.0") for VFIO-bound GPUs.
// Set GPU_PCIS env to a comma-separated list to override (e.g. "0000:01:00.0,0000:02:00.0").
// Otherwise scans /sys/bus/pci/drivers/vfio-pci/ for devices already bound to VFIO.
func detectGPUs() []string {
	if v := os.Getenv("GPU_PCIS"); v != "" {
		out := []string{}
		for _, p := range strings.Split(v, ",") {
			p = strings.TrimSpace(p)
			if p != "" {
				out = append(out, p)
			}
		}
		return out
	}
	entries, err := os.ReadDir("/sys/bus/pci/drivers/vfio-pci")
	if err != nil {
		return nil
	}
	out := []string{}
	for _, e := range entries {
		// VFIO bind dirs look like "0000:01:00.0" — 4-2-2.1 BDF format.
		if isBDF(e.Name()) {
			out = append(out, e.Name())
		}
	}
	return out
}

// isBDF reports whether name is a PCI address in 4-2-2.1 form, e.g. "0000:01:00.0".
func isBDF(name string) bool {
	return len(name) == 12 && name[4] == ':' && name[7] == ':' && name[10] == '.'
}
