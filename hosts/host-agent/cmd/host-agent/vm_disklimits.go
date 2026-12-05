package main

// One sandbox's own disk limits, from its org (control plane: the org's
// vmDiskMBps / vmDiskIOPS, orgDiskLimits in apps/api/src/config.ts).
//
// The host's PT_VM_DISK_MBPS / PT_VM_DISK_IOPS (vm_ratelimit.go) cap every
// guest disk on the host the same: prod runs 200 MB/s and 10000 IOPS, so a
// 256 MB write + sync in a guest measured 345-386 MB/s (one full 200 MB bucket
// plus 200 MB/s refill) on NVMe that does several GB/s. An org given its own
// numbers gets them in place of the host's, higher or lower, on every guest
// disk of its sandboxes: the root disk, each volume and the scratch disk, at
// cold boot (startVMAt), on every restore (rewriteSnapConfigForRestore,
// patchSnapshotConfig) and on a hot-plugged volume (volAddDisk).
//
// Wire: every command that brings a VM up (vmLifecycleOps) may carry
//
//	"diskLimits": {"mbps": <MB/s>, "iops": <ops/s>}
//
// in its payload, keyed by the payload's sandboxId (the VM being brought up:
// for a clone, the new sandbox). A field that is absent, 0 or not a whole
// number in range keeps the host's own value for that field, so 0 never means
// unlimited through this path. A lifecycle command WITHOUT the field forgets
// any override the sandbox had, so the VM it brings up gets the host flags
// exactly as before this existed. The NIC is never touched: its bucket belongs
// to fair sharing (vm_fairshare.go) and PT_VM_NET_MBPS.
//
// Compatibility: a control plane that predates this sends no field (host
// flags, as today); a host that predates it ignores the field (host flags).
//
// The override lives in memory for the life of the VM. A volume hot-plugged
// after a host-agent restart gets the host flags until the sandbox's next
// boot or resume re-sends its limits; the VM's root disk keeps the limiter CH
// was started or restored with.

import (
	"bytes"
	"encoding/json"
	"log"
	"strconv"
	"sync"
)

// diskLimitOverride is one sandbox's disk numbers. A zero field keeps the
// host's value for that field.
type diskLimitOverride struct {
	MBps uint64
	IOPS uint64
}

// sandboxDiskLimits: sandbox id -> diskLimitOverride.
var sandboxDiskLimits sync.Map

// parseDiskLimits reads a payload's diskLimits. ok is false when it is
// absent, null, malformed, or carries no usable field.
func parseDiskLimits(raw json.RawMessage) (diskLimitOverride, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return diskLimitOverride{}, false
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return diskLimitOverride{}, false
	}
	field := func(k string, max uint64) uint64 {
		v, err := strconv.ParseUint(string(bytes.TrimSpace(m[k])), 10, 64)
		if err != nil || v == 0 || v > max {
			return 0
		}
		return v
	}
	o := diskLimitOverride{MBps: field("mbps", vmRateMaxDiskMBps), IOPS: field("iops", vmRateMaxDiskIOPS)}
	return o, o.MBps > 0 || o.IOPS > 0
}

// noteSandboxDiskLimits records (or forgets) the disk limits a lifecycle
// command carries, before the command runs. fallbackID is the command's
// sandbox_id, used when the payload names none.
func noteSandboxDiskLimits(op, fallbackID string, payload json.RawMessage) {
	var p struct {
		SandboxID  string          `json:"sandboxId"`
		DiskLimits json.RawMessage `json:"diskLimits"`
	}
	_ = json.Unmarshal(payload, &p)
	id := p.SandboxID
	if id == "" {
		id = fallbackID
	}
	if id == "" {
		return
	}
	o, ok := parseDiskLimits(p.DiskLimits)
	if !ok {
		sandboxDiskLimits.Delete(id)
		return
	}
	sandboxDiskLimits.Store(id, o)
	log.Printf("[host-agent] %s %s: org disk limits %d MB/s %d IOPS in place of the host's (0 = the host's value)", id, op, o.MBps, o.IOPS)
}

// forgetSandboxDiskLimits drops a sandbox's override when it leaves the host.
func forgetSandboxDiskLimits(id string) { sandboxDiskLimits.Delete(id) }

// vmRateLimitsFor is this host's limits for one sandbox: the host flags, with
// the sandbox's own disk numbers in place of the disk fields it sets. The NIC
// field is always the host's.
func vmRateLimitsFor(sandboxID string) vmRateLimits {
	l := vmRateLimitsFromEnv()
	if v, ok := sandboxDiskLimits.Load(sandboxID); ok {
		o := v.(diskLimitOverride)
		if o.MBps > 0 {
			l.DiskMBps = o.MBps
		}
		if o.IOPS > 0 {
			l.DiskIOPS = o.IOPS
		}
	}
	return l
}
