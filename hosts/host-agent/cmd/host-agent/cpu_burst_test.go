package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A burst VM (cpu_burst.go): weighted as its charge, capped at its threads.

func scopeProp(args []string, name string) string {
	for _, a := range args {
		if v, ok := strings.CutPrefix(a, "--property="+name+"="); ok {
			return v
		}
	}
	return ""
}

func TestVMScopeArgsCapWeighsTheChargeAndCapsTheThreads(t *testing.T) {
	for _, tc := range []struct {
		cpu, cpuMax   int
		weight, quota string
	}{
		{2, 4, "200", "400%"}, // a burst browser: a 2 vCPU VM's share, up to 4 cores
		{2, 2, "200", "200%"}, // every other VM, as before
		{2, 0, "200", "200%"}, // no threads named: its charge
		{4, 2, "400", "400%"}, // threads below the charge never lower its cap
		{0, 0, "100", "100%"}, // older paths without the spec, as before
	} {
		args := vmScopeArgsCap("u", tc.cpu, tc.cpuMax, 2048)
		if w, q := scopeProp(args, "CPUWeight"), scopeProp(args, "CPUQuota"); w != tc.weight || q != tc.quota {
			t.Fatalf("cpu %d, cpuMax %d: CPUWeight=%s CPUQuota=%s, want %s and %s", tc.cpu, tc.cpuMax, w, q, tc.weight, tc.quota)
		}
	}
	// vmScopeArgs is a VM of its charge: the same arguments, so the launch and
	// its readiness self-test still validate one property set.
	if a, b := strings.Join(vmScopeArgs("u", 2, 2048), " "), strings.Join(vmScopeArgsCap("u", 2, 2, 2048), " "); a != b {
		t.Fatalf("vmScopeArgs %q != vmScopeArgsCap at its charge %q", a, b)
	}
}

func withBurstJail(t *testing.T, sandboxID string) string {
	t.Helper()
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old; vmCPUMax.Delete(sandboxID) })
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	return jail
}

func TestScopedLaunchOfABurstVM(t *testing.T) {
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
	const sbx = "sbx_burst"
	withBurstJail(t, sbx)

	setVMCPUMax(sbx, 2, 4)
	args := launchCH(sbx, 2, 2048, []string{"--api-socket", "/tmp/b.sock"}).Args
	if w, q := scopeProp(args, "CPUWeight"), scopeProp(args, "CPUQuota"); w != "200" || q != "400%" {
		t.Fatalf("a burst VM's scope: CPUWeight=%s CPUQuota=%s, want 200 and 400%%: %v", w, q, args)
	}
	// Another VM on the host is untouched.
	other := launchCH("sbx_other", 2, 2048, []string{"--api-socket", "/tmp/o.sock"}).Args
	if q := scopeProp(other, "CPUQuota"); q != "200%" {
		t.Fatalf("a VM with no burst got CPUQuota=%s", q)
	}
	// A cold boot (startVMAt) clears it: back to its charge.
	setVMCPUMax(sbx, 2, 0)
	args = launchCH(sbx, 2, 2048, []string{"--api-socket", "/tmp/b.sock"}).Args
	if q := scopeProp(args, "CPUQuota"); q != "200%" {
		t.Fatalf("after its burst was cleared: CPUQuota=%s, want 200%%", q)
	}
}

func TestBurstSurvivesStopAndAdoption(t *testing.T) {
	const sbx = "sbx_burst_adopt"
	jail := withBurstJail(t, sbx)

	setVMCPUMax(sbx, 2, 4)
	if got := stopMetaCPUMax(sbx, 2); got != 4 {
		t.Fatalf("a stop records cpuMax %d, want 4", got)
	}
	if b, err := os.ReadFile(filepath.Join(jail, cpuBurstMarker)); err != nil || strings.TrimSpace(string(b)) != "2 4" {
		t.Fatalf("jail marker %q (%v), want \"2 4\"", b, err)
	}
	// A restarted agent adopts the VM from CH, which reports 4 vCPUs: the
	// marker gives back its charge, and the burst.
	vmCPUMax.Delete(sbx)
	if cpu := adoptedCPU(sbx, jail, 4); cpu != 2 || vmCPUMaxFor(sbx, cpu) != 4 {
		t.Fatalf("adopted at cpu %d, cap %d; want 2 and 4", cpu, vmCPUMaxFor(sbx, cpu))
	}
	// A marker that does not name the VM's vCPUs is ignored: adopted as before.
	vmCPUMax.Delete(sbx)
	if cpu := adoptedCPU(sbx, jail, 8); cpu != 8 || vmCPUMaxFor(sbx, cpu) != 8 {
		t.Fatalf("a mismatched marker changed the adoption: cpu %d", cpu)
	}
	// Not bursting: nothing recorded, the marker gone, adoption as before.
	setVMCPUMax(sbx, 2, 2)
	if got := stopMetaCPUMax(sbx, 2); got != 0 {
		t.Fatalf("a VM of its charge records cpuMax %d", got)
	}
	if _, err := os.Stat(filepath.Join(jail, cpuBurstMarker)); !os.IsNotExist(err) {
		t.Fatalf("the marker outlived the burst: %v", err)
	}
	if cpu := adoptedCPU(sbx, jail, 4); cpu != 4 {
		t.Fatalf("adopted at %d with no marker, want 4", cpu)
	}
}

func TestSnapshotBootVcpus(t *testing.T) {
	if n := snapshotBootVcpus([]byte(`{"cpus":{"boot_vcpus":4,"max_vcpus":4}}`)); n != 4 {
		t.Fatalf("boot_vcpus 4 read as %d", n)
	}
	for _, bad := range []string{`{}`, `not json`, ``} {
		if n := snapshotBootVcpus([]byte(bad)); n != 0 {
			t.Fatalf("%q read as %d vCPUs", bad, n)
		}
	}
}

// The wire: restore_clone's cpuMax reaches the scope (never above the image's
// vCPUs), a memory stop keeps it, its resume applies it, and every cold boot
// or snapshot restore clears it.
func TestBurstIsWiredThroughRestoreStopAndResume(t *testing.T) {
	mainSrc := readSource(t, "main.go")
	if !strings.Contains(mainSrc, "CpuMax int `json:\"cpuMax,omitempty\"`") ||
		!strings.Contains(mainSrc, "restoreCloneOpts(p.SandboxID, p.TemplateName, p.Cpu, p.RamMb, p.EnvVars, p.Egress, p.FastNet, p.CpuMax)") {
		t.Fatal("sandbox.restore_clone must read cpuMax and hand it to restoreCloneOpts")
	}
	snap := readSource(t, "snapshot.go")
	clone := funcBody(t, snap, "func restoreCloneFrom(")
	set, launch := strings.Index(clone, "setVMCPUMax(sandboxID, cpu, min(img.cpuMax, snapshotBootVcpus(cfgBytes)))"), strings.Index(clone, "startCH(sandboxID, cpu, ramMb, args,")
	if set < 0 || launch < 0 || set > launch {
		t.Fatal("restoreCloneFrom must set the burst, capped at the image's vCPUs, before it starts CH")
	}
	if !strings.Contains(funcBody(t, snap, "func restoreVM("), "setVMCPUMax(sandboxID, snapCpu, 0)") {
		t.Fatal("restoreVM must clear any burst before its launch")
	}
	start := funcBody(t, mainSrc, "func startVMAt(")
	if c, p := strings.Index(start, "setVMCPUMax(sandboxID, cpu, 0)"), strings.Index(start, "prelaunchCH("); c < 0 || p < 0 || c > p {
		t.Fatal("a cold boot must clear any burst before its launch")
	}
	pause := readSource(t, "pause.go")
	if !strings.Contains(funcBody(t, pause, "func pauseAndSave("), "CpuMax: stopMetaCPUMax(sandboxID, v.cpu)") {
		t.Fatal("a memory stop must record the burst in its stop meta")
	}
	resume := funcBody(t, pause, "func loadAndResumeLocked(")
	if s, p := strings.Index(resume, "setVMCPUMax(sandboxID, meta.Cpu, meta.CpuMax)"), strings.Index(resume, "prelaunchCH(sandboxID, meta.Cpu"); s < 0 || p < 0 || s > p {
		t.Fatal("a memory resume must apply the recorded burst before its launch")
	}
	if !strings.Contains(funcBody(t, readSource(t, "live_resize.go"), "func resizeSandboxLive("), "setVMCPUMax(sandboxID, cpu, 0)") {
		t.Fatal("a live resize must end the burst")
	}
	if !strings.Contains(funcBody(t, mainSrc, "func entryFromDiskT("), "adoptedCPU(sandboxID, jailDir, info.Config.Cpus.BootVcpus)") {
		t.Fatal("an adopted VM must take its charge from its burst marker")
	}
}
