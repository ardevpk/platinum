package main

// A burst VM: more vCPU threads than it is charged for. The control plane's
// burst browser (apps/api browsers/image.ts BURST_VCPUS) restores a capture
// taken at 4 vCPUs while placement, the warm pool and billing count it as the
// 2 vCPU sandbox its row says. Its scope (vmScopeArgsCap) is then
//
//	CPUWeight = cpu x 100      its charge: under contention it gets the share of
//	                           a VM of its charged size, never more
//	CPUQuota  = cpuMax x 100%  its threads: when the host has idle cores it may
//	                           use up to that many
//
// The weight covers the whole VM, so under contention all its vCPUs slow down
// evenly. Putting the extra vCPUs in an idle class instead (cpu.idle) would
// starve whole vCPUs on a busy host, and a guest thread (or a lock holder) on
// one of them would stall; that is worse than a 2 vCPU guest.
//
// cpuMax arrives on sandbox.restore_clone. An agent without this file ignores
// it and caps the VM at its charge: before a host roll a burst browser has no
// more than it is charged for. A memory stop keeps cpuMax in the stop meta
// (stopSnapMeta.CpuMax), so its resume is weighted and capped the same. The
// jail marker keeps the charge for a VM a restarted agent adopts: entryFromDisk
// reads the VM's vCPUs from CH, which are its threads, not its charge.

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// vmCPUMax: sandboxID -> the VM's threads, held only while above its charge.
var vmCPUMax sync.Map

// cpuBurstMarker, in the VM's jail: "<charge> <threads>", only while it bursts.
const cpuBurstMarker = "cpu-burst"

// setVMCPUMax records a VM's threads (cpuMax) beside its charge (cpu) before
// its launch, and its jail marker with them. cpuMax at or below cpu (or no
// charge) means the VM does not burst: both are cleared.
func setVMCPUMax(sandboxID string, cpu, cpuMax int) {
	marker := filepath.Join(jailDirFor(sandboxID), cpuBurstMarker)
	if cpu <= 0 || cpuMax <= cpu {
		vmCPUMax.Delete(sandboxID)
		if err := os.Remove(marker); err != nil && !os.IsNotExist(err) {
			log.Printf("[cpu-burst] %s: remove %s: %v", sandboxID, marker, err)
		}
		return
	}
	vmCPUMax.Store(sandboxID, cpuMax)
	if err := os.WriteFile(marker, []byte(fmt.Sprintf("%d %d\n", cpu, cpuMax)), 0o644); err != nil {
		// The launch is unaffected; only an adoption after an agent restart
		// would record the VM at its threads.
		log.Printf("[cpu-burst] %s: write %s: %v", sandboxID, marker, err)
	}
}

// vmCPUMaxFor is the VM's cap in vCPUs: its threads while it bursts, else its
// charge.
func vmCPUMaxFor(sandboxID string, cpu int) int {
	if v, ok := vmCPUMax.Load(sandboxID); ok {
		if n, _ := v.(int); n > cpu {
			return n
		}
	}
	return cpu
}

// stopMetaCPUMax is what a stop records for its resume: the VM's threads while
// it bursts, else 0 (the field is left out).
func stopMetaCPUMax(sandboxID string, cpu int) int {
	if n := vmCPUMaxFor(sandboxID, cpu); n > cpu {
		return n
	}
	return 0
}

// adoptedCPU is the charge of a VM a restarted agent adopts with vcpus vCPUs:
// its marker's charge when the marker names exactly those threads (the burst
// is then recorded again), else vcpus, as before.
func adoptedCPU(sandboxID, jailDir string, vcpus int) int {
	b, err := os.ReadFile(filepath.Join(jailDir, cpuBurstMarker))
	if err != nil {
		return vcpus
	}
	var charge, threads int
	if n, _ := fmt.Sscanf(strings.TrimSpace(string(b)), "%d %d", &charge, &threads); n != 2 || threads != vcpus || charge <= 0 || charge >= threads {
		return vcpus
	}
	vmCPUMax.Store(sandboxID, threads)
	return charge
}

// snapshotBootVcpus is the vCPU count a CH snapshot config restores with, or 0
// when it does not say.
func snapshotBootVcpus(cfg []byte) int {
	var c struct {
		Cpus struct {
			BootVcpus int `json:"boot_vcpus"`
		} `json:"cpus"`
	}
	if json.Unmarshal(cfg, &c) != nil {
		return 0
	}
	return c.Cpus.BootVcpus
}
