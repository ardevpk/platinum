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
// The override is kept in memory and in the sandbox's jail dir
// (disk-limits.json, written once the dir exists), so a host agent that
// restarted still gives a hot-plugged volume, and a baseline re-run, the
// org's numbers, and the vold child (another process) reads them from there.
// Every lifecycle command rewrites or removes it before it runs.

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// diskLimitOverride is one sandbox's disk numbers. A zero field keeps the
// host's value for that field.
type diskLimitOverride struct {
	MBps uint64 `json:"mbps"`
	IOPS uint64 `json:"iops"`
}

// diskLimitEntry is one sandbox's override in memory; persisted once it is
// in the jail dir.
type diskLimitEntry struct {
	o         diskLimitOverride
	persisted atomic.Bool
}

// sandboxDiskLimits: sandbox id -> *diskLimitEntry.
var sandboxDiskLimits sync.Map

// diskLimitsFile is where a sandbox's override is kept beside its VM.
func diskLimitsFile(id string) string { return filepath.Join(jailDirFor(id), "disk-limits.json") }

// persist writes the override into the jail dir once the dir exists (a create
// records it before the dir is made). Best effort: the memory copy holds.
func (e *diskLimitEntry) persist(id string) {
	if fi, err := os.Stat(jailDirFor(id)); err != nil || !fi.IsDir() {
		return
	}
	b, _ := json.Marshal(e.o)
	tmp := diskLimitsFile(id) + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		log.Printf("[host-agent] %s: keep disk limits: %v", id, err)
		return
	}
	if err := os.Rename(tmp, diskLimitsFile(id)); err != nil {
		_ = os.Remove(tmp)
		log.Printf("[host-agent] %s: keep disk limits: %v", id, err)
		return
	}
	e.persisted.Store(true)
}

// readDiskLimitsFile is the override kept in the jail dir, if any.
func readDiskLimitsFile(id string) (diskLimitOverride, bool) {
	b, err := os.ReadFile(diskLimitsFile(id))
	if err != nil {
		return diskLimitOverride{}, false
	}
	return parseDiskLimits(b)
}

// sandboxDiskOverride is the sandbox's override: memory first, else the jail
// dir (a host agent that restarted). A memory copy not yet on disk is written.
func sandboxDiskOverride(id string) (diskLimitOverride, bool) {
	if v, ok := sandboxDiskLimits.Load(id); ok {
		e := v.(*diskLimitEntry)
		if !e.persisted.Load() {
			e.persist(id)
		}
		return e.o, true
	}
	o, ok := readDiskLimitsFile(id)
	if !ok {
		return diskLimitOverride{}, false
	}
	e := &diskLimitEntry{o: o}
	e.persisted.Store(true)
	sandboxDiskLimits.LoadOrStore(id, e)
	return o, true
}

// dropSandboxDiskLimits removes a sandbox's override from memory and disk.
func dropSandboxDiskLimits(id string) {
	sandboxDiskLimits.Delete(id)
	if err := os.Remove(diskLimitsFile(id)); err != nil && !os.IsNotExist(err) {
		log.Printf("[host-agent] %s: drop disk limits: %v", id, err)
	}
}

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
		dropSandboxDiskLimits(id)
		return
	}
	e := &diskLimitEntry{o: o}
	e.persist(id)
	sandboxDiskLimits.Store(id, e)
	log.Printf("[host-agent] %s %s: org disk limits %d MB/s %d IOPS in place of the host's (0 = the host's value)", id, op, o.MBps, o.IOPS)
}

// forgetSandboxDiskLimits drops a sandbox's override when it leaves the host.
func forgetSandboxDiskLimits(id string) { dropSandboxDiskLimits(id) }

// vmRateLimitsFor is this host's limits for one sandbox: the host flags, with
// the sandbox's own disk numbers in place of the disk fields it sets. The NIC
// field is always the host's.
func vmRateLimitsFor(sandboxID string) vmRateLimits {
	l := vmRateLimitsFromEnv()
	if o, ok := sandboxDiskOverride(sandboxID); ok {
		if o.MBps > 0 {
			l.DiskMBps = o.MBps
		}
		if o.IOPS > 0 {
			l.DiskIOPS = o.IOPS
		}
	}
	return l
}

// voldGuestDiskBps is one sandbox's guest disk rate for vold's backpressure
// (vold.Config.GuestDiskBpsFor): the org's own MB/s kept in the jail dir, or
// 0 (vold then uses the host's). vold runs as a child process, so it reads
// the file, not the host agent's memory; an answer is reused for 10 s.
func voldGuestDiskBps(sandboxID string) int64 {
	now := time.Now()
	if v, ok := voldDiskBpsCache.Load(sandboxID); ok {
		if c := v.(voldDiskBpsAt); now.Sub(c.at) < voldDiskBpsTTL {
			return c.bps
		}
	}
	var bps int64
	if o, ok := readDiskLimitsFile(sandboxID); ok && o.MBps > 0 {
		bps = int64(o.MBps) * 1_000_000
	}
	voldDiskBpsCache.Store(sandboxID, voldDiskBpsAt{bps: bps, at: now})
	return bps
}

const voldDiskBpsTTL = 10 * time.Second

type voldDiskBpsAt struct {
	bps int64
	at  time.Time
}

var voldDiskBpsCache sync.Map
