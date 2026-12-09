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
// cpuMax arrives on sandbox.restore_clone, only for the browsers service's own
// create of an org granted it. An agent without this file ignores it and caps
// the VM at its charge: before a host roll a burst browser has no more than it
// is charged for. A memory stop keeps cpuMax in the stop meta
// (stopSnapMeta.CpuMax), so its resume is weighted and capped the same. A VM a
// restarted agent adopts is read back from its own scope (adoptedCPU): CH
// reports its threads, the scope's CPUWeight its charge.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// vmCPUMax: sandboxID -> the VM's threads, held only while above its charge.
var vmCPUMax sync.Map

// setVMCPUMax records a VM's threads (cpuMax) beside its charge (cpu) before
// its launch. cpuMax at or below cpu (or no charge) means the VM does not
// burst: any earlier record is cleared.
func setVMCPUMax(sandboxID string, cpu, cpuMax int) {
	if cpu <= 0 || cpuMax <= cpu {
		vmCPUMax.Delete(sandboxID)
		return
	}
	vmCPUMax.Store(sandboxID, cpuMax)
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

// scopeCPU reads the CPUWeight and the CPUQuota (whole cores; 0 = none) of a
// sandbox's live VM scope under scopeDir: what its launch gave it, whichever
// agent launched it. ok is false when it has none (launched uncapped) or more
// than one holds processes.
func scopeCPU(scopeDir, sandboxID string) (weight, quotaCores int, ok bool) {
	dirs, _ := filepath.Glob(filepath.Join(scopeDir, "pt-vm-"+sandboxID+"-*.scope"))
	var live string
	for _, d := range dirs {
		if b, err := os.ReadFile(filepath.Join(d, "cgroup.procs")); err == nil && len(strings.TrimSpace(string(b))) > 0 {
			if live != "" {
				return 0, 0, false
			}
			live = d
		}
	}
	if live == "" {
		return 0, 0, false
	}
	wb, err := os.ReadFile(filepath.Join(live, "cpu.weight"))
	if err != nil {
		return 0, 0, false
	}
	if weight, err = strconv.Atoi(strings.TrimSpace(string(wb))); err != nil {
		return 0, 0, false
	}
	if mb, err := os.ReadFile(filepath.Join(live, "cpu.max")); err == nil {
		// "<quota> <period>" in microseconds, or "max <period>".
		if f := strings.Fields(string(mb)); len(f) == 2 {
			q, qerr := strconv.Atoi(f[0])
			p, perr := strconv.Atoi(f[1])
			if qerr == nil && perr == nil && p > 0 {
				quotaCores = q / p
			}
		}
	}
	return weight, quotaCores, true
}

// adoptedCPU is the charge a restarted agent records for a VM it adopts with
// vcpus vCPUs (CH's own count, its threads). A scope weighted below its
// threads is a VM that runs more threads than it is charged for: a burst
// browser, a memory clone of one, or one an older agent restored capped at its
// charge. It is recorded at its charge, and its burst kept while its quota is
// above that. Anything else (no scope, the minimum weight 100, a weight at or
// above its threads) is recorded at vcpus, as before.
func adoptedCPU(sandboxID string, vcpus int) int {
	w, q, ok := scopeCPU(chScopeDir, sandboxID)
	if !ok || w <= 100 || w%100 != 0 || w/100 >= vcpus {
		return vcpus
	}
	charge := w / 100
	setVMCPUMax(sandboxID, charge, min(q, vcpus))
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
