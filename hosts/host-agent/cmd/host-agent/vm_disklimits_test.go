package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// The prod host flags (2026-12-05): 500 Mb/s NIC, 200 MB/s and 10000 IOPS per disk.
func setProdRateEnv(t *testing.T) {
	t.Helper()
	setVMRateEnv(t, "500", "200", "10000")
}

// noteFor records a lifecycle command's payload as handle() does, and forgets
// it at the end of the test.
func noteFor(t *testing.T, op, id, payload string) {
	t.Helper()
	noteSandboxDiskLimits(op, id, json.RawMessage(payload))
	t.Cleanup(func() { forgetSandboxDiskLimits(id) })
}

// A sandbox whose org has its own numbers gets them on every guest disk of a
// cold boot; the NIC keeps the host's; a sandbox without them gets exactly
// today's argv.
func TestOrgDiskLimitsReplaceTheHostsOnColdBootDisks(t *testing.T) {
	setProdRateEnv(t)
	noteFor(t, "sandbox.create", "sbx_fast", `{"sandboxId":"sbx_fast","diskLimits":{"mbps":2000,"iops":50000}}`)
	noteFor(t, "sandbox.create", "sbx_plain", `{"sandboxId":"sbx_plain"}`)

	host := vmRateLimitsFromEnv()
	fast := vmRateLimitsFor("sbx_fast")
	if fast.DiskMBps != 2000 || fast.DiskIOPS != 50000 {
		t.Fatalf("override not applied: %+v", fast)
	}
	if fast.NetMbps != host.NetMbps || chNetSpec(rlTap, rlMac, fast) != chNetSpec(rlTap, rlMac, host) {
		t.Errorf("the NIC changed: %q vs host %q", chNetSpec(rlTap, rlMac, fast), chNetSpec(rlTap, rlMac, host))
	}
	got := withDiskRateLimits([]string{rlRoot, rlVol}, fast)
	for i, base := range []string{rlRoot, rlVol} {
		if want := base + ",bw_size=2000000000,bw_refill_time=1000,ops_size=50000,ops_refill_time=1000"; got[i] != want {
			t.Errorf("disk %d = %q, want %q", i, got[i], want)
		}
	}

	plain := vmRateLimitsFor("sbx_plain")
	if plain != host {
		t.Fatalf("a sandbox without limits got %+v, want the host's %+v", plain, host)
	}
	a, b := withDiskRateLimits([]string{rlRoot, rlVol}, plain), withDiskRateLimits([]string{rlRoot, rlVol}, host)
	if strings.Join(a, " ") != strings.Join(b, " ") {
		t.Errorf("argv without an override differs from today's: %q vs %q", a, b)
	}
}

// Lower than the host is honoured too; a field the org leaves out, or sends
// as 0 or junk, keeps the host's value; 0 never means unlimited here.
func TestOrgDiskLimitsFieldByField(t *testing.T) {
	setProdRateEnv(t)
	for _, tc := range []struct {
		name, limits string
		mbps, iops   uint64
	}{
		{"lower", `{"mbps":50,"iops":500}`, 50, 500},
		{"mbps only", `{"mbps":2000}`, 2000, 10000},
		{"iops only", `{"iops":40000}`, 200, 40000},
		{"zero is not unlimited", `{"mbps":0,"iops":0}`, 200, 10000},
		{"negative", `{"mbps":-5,"iops":-1}`, 200, 10000},
		{"fraction", `{"mbps":1.5,"iops":2e3}`, 200, 10000},
		{"string", `{"mbps":"2000"}`, 200, 10000},
		{"over max", `{"mbps":1000001,"iops":100000001}`, 200, 10000},
		{"null", `null`, 200, 10000},
		{"not an object", `[1,2]`, 200, 10000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			noteFor(t, "sandbox.start", "sbx_t", `{"sandboxId":"sbx_t","diskLimits":`+tc.limits+`}`)
			l := vmRateLimitsFor("sbx_t")
			if l.DiskMBps != tc.mbps || l.DiskIOPS != tc.iops || l.NetMbps != 500 {
				t.Errorf("got %+v, want disk %d MB/s %d IOPS, net 500", l, tc.mbps, tc.iops)
			}
		})
	}
}

// The override lives for the VM: the next boot or resume without the field
// goes back to the host flags; a clone's limits key on the NEW sandbox; the
// command's sandbox_id is the fallback key; delete forgets.
func TestOrgDiskLimitsLifetime(t *testing.T) {
	setProdRateEnv(t)
	noteFor(t, "sandbox.create", "sbx_a", `{"sandboxId":"sbx_a","diskLimits":{"mbps":2000}}`)
	if vmRateLimitsFor("sbx_a").DiskMBps != 2000 {
		t.Fatal("create did not record")
	}
	noteSandboxDiskLimits("sandbox.start", "sbx_a", json.RawMessage(`{"sandboxId":"sbx_a"}`))
	if got := vmRateLimitsFor("sbx_a"); got != vmRateLimitsFromEnv() {
		t.Errorf("a start without the field kept the override: %+v", got)
	}

	noteFor(t, "sandbox.clone", "sbx_src", `{"sourceSandboxId":"sbx_src","sandboxId":"sbx_new","diskLimits":{"mbps":3000}}`)
	t.Cleanup(func() { forgetSandboxDiskLimits("sbx_new") })
	if vmRateLimitsFor("sbx_new").DiskMBps != 3000 || vmRateLimitsFor("sbx_src").DiskMBps != 200 {
		t.Errorf("clone limits keyed wrong: new=%+v src=%+v", vmRateLimitsFor("sbx_new"), vmRateLimitsFor("sbx_src"))
	}

	noteFor(t, "sandbox.resize_boot", "sbx_cmd", `{"diskLimits":{"iops":20000}}`)
	if vmRateLimitsFor("sbx_cmd").DiskIOPS != 20000 {
		t.Error("the command's sandbox_id is not used when the payload names none")
	}
	forgetSandboxDiskLimits("sbx_cmd")
	if vmRateLimitsFor("sbx_cmd") != vmRateLimitsFromEnv() {
		t.Error("forget left the override")
	}
}

// Restores: the stop-snap resume and the clone/template restore set the
// sandbox's own disk limiter; the NIC limiter is the host's either way, and a
// sandbox without an override is rewritten exactly as today.
func TestOrgDiskLimitsReachRestoreRewrites(t *testing.T) {
	setProdRateEnv(t)
	noteFor(t, "sandbox.start", "sbx_fast", `{"sandboxId":"sbx_fast","diskLimits":{"mbps":2000,"iops":50000}}`)
	const wantDisk = `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":2000000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":50000}}`
	const wantNet = `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":62500000},"ops":null}`

	dir := t.TempDir()
	rewrite := func(lim vmRateLimits) map[string]any {
		cfg := filepath.Join(dir, "config.json")
		if err := os.WriteFile(cfg, []byte(rlSnapConfig), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := rewriteSnapConfigForRestore(cfg, lim); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(cfg)
		return decodeRL(t, b)
	}
	c := rewrite(vmRateLimitsFor("sbx_fast"))
	if got := rlOf(t, c["disks"].([]any)[0]); got != wantDisk {
		t.Errorf("stop-snap resume disk = %s, want %s", got, wantDisk)
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != wantNet {
		t.Errorf("stop-snap resume NIC = %s, want the host's %s", got, wantNet)
	}
	a, _ := json.Marshal(rewrite(vmRateLimitsFor("sbx_other")))
	b, _ := json.Marshal(rewrite(vmRateLimitsFromEnv()))
	if string(a) != string(b) {
		t.Errorf("no override: resume config differs from the host-flag rewrite\n%s\n%s", a, b)
	}

	out, err := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFor("sbx_fast"))
	if err != nil {
		t.Fatal(err)
	}
	c = decodeRL(t, out)
	if got := rlOf(t, c["disks"].([]any)[0]); got != wantDisk {
		t.Errorf("clone restore disk = %s, want %s", got, wantDisk)
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != wantNet {
		t.Errorf("clone restore NIC = %s, want the host's %s", got, wantNet)
	}
	x, _ := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFor("sbx_other"))
	y, _ := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFromEnv())
	if string(x) != string(y) {
		t.Errorf("no override: clone config differs from the host-flag rewrite")
	}
}

// A hot-plugged volume of a sandbox with an override gets the same limiter.
func TestOrgDiskLimitsReachHotPluggedVolumes(t *testing.T) {
	setProdRateEnv(t)
	noteFor(t, "sandbox.start", "sbx_fast", `{"sandboxId":"sbx_fast","diskLimits":{"mbps":2000}}`)
	d := vold.Device{NodePath: "/var/x/vol/vm_1", CHID: "vol1", Serial: "pv1"}
	raw, _ := json.Marshal(volDiskConfig(d, 2, vmRateLimitsFor("sbx_fast"))["rate_limiter_config"])
	if want := `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":2000000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":10000}}`; string(raw) != want {
		t.Errorf("hot-plug limiter = %s, want %s", raw, want)
	}
}

// Every place a guest disk gets its limiter asks for THIS sandbox's limits,
// and handle() records them for every command that brings a VM up, before it
// runs. Reverting any one of these wirings fails here.
func TestEveryGuestDiskPathUsesTheSandboxsLimits(t *testing.T) {
	if !strings.Contains(funcBody(t, srcOf(t, "main.go"), "func startVMAt("), "rateLimits := vmRateLimitsFor(sandboxID)") {
		t.Error("startVMAt's disks do not use the sandbox's limits")
	}
	if !strings.Contains(funcBody(t, srcOf(t, "pause.go"), "func loadAndResumeLocked("), `rewriteSnapConfigForRestore(filepath.Join(snapDir, "config.json"), vmRateLimitsFor(sandboxID))`) {
		t.Error("the stop-snap resume rewrite does not use the sandbox's limits")
	}
	snap := srcOf(t, "snapshot.go")
	if n := strings.Count(snap, `filepath.Join(jailDir, "vsock.sock"), vmRateLimitsFor(sandboxID))`); n != 3 || strings.Count(snap, "patchSnapshotConfig(cfgBytes") != 3 {
		t.Errorf("each of the 3 clone/restore patchSnapshotConfig calls must pass vmRateLimitsFor(sandboxID); %d do", n)
	}
	if !strings.Contains(funcBody(t, srcOf(t, "vol_attach.go"), "func volAddDisk("), "vmRateLimitsFor(sandboxID)") {
		t.Error("volAddDisk does not use the sandbox's limits")
	}
	h := funcBody(t, srcOf(t, "main.go"), "func handle(")
	note := strings.Index(h, "if vmLifecycleOps[c.Op] {\n\t\tnoteSandboxDiskLimits(c.Op, sbxLabel, c.Payload)")
	sw := strings.Index(h, "switch c.Op {")
	if note < 0 || sw < 0 || note > sw {
		t.Errorf("handle() must record a lifecycle command's diskLimits before dispatching it (note=%d switch=%d)", note, sw)
	}
	// Only vm_disklimits.go reads the disk override; the NIC never does.
	for _, f := range []string{"vm_ratelimit.go", "vm_fairshare.go"} {
		if strings.Contains(srcOf(t, f), "sandboxDiskLimits") {
			t.Errorf("%s reads the per-sandbox disk override", f)
		}
	}
}

// useTempDataRoot points the jail dirs at a test directory.
func useTempDataRoot(t *testing.T) string {
	t.Helper()
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	return dataRoot
}

// restartAgent drops every in-memory override, as a host-agent restart does.
func restartAgent() {
	sandboxDiskLimits.Range(func(k, _ any) bool { sandboxDiskLimits.Delete(k); return true })
	voldDiskBpsCache.Range(func(k, _ any) bool { voldDiskBpsCache.Delete(k); return true })
}

// The override is kept in the jail dir: after a host-agent restart a
// hot-plugged volume and the vold child still get the org's numbers; a
// lifecycle command without them, and delete_dir, remove it.
func TestOrgDiskLimitsSurviveAHostAgentRestart(t *testing.T) {
	setProdRateEnv(t)
	root := useTempDataRoot(t)
	// A create records it before its jail dir exists; the first use after writes it.
	noteFor(t, "sandbox.create", "sbx_p", `{"sandboxId":"sbx_p","diskLimits":{"mbps":2000,"iops":50000}}`)
	if err := os.MkdirAll(filepath.Join(root, "vms", "sbx_p"), 0o755); err != nil {
		t.Fatal(err)
	}
	if vmRateLimitsFor("sbx_p").DiskMBps != 2000 {
		t.Fatal("override not applied before the restart")
	}
	restartAgent()
	if got := vmRateLimitsFor("sbx_p"); got.DiskMBps != 2000 || got.DiskIOPS != 50000 || got.NetMbps != 500 {
		t.Fatalf("after a host-agent restart got %+v, want the org's 2000 MB/s 50000 IOPS (NIC 500)", got)
	}
	d := vold.Device{NodePath: "/var/x/vol/vm_1", CHID: "vol1", Serial: "pv1"}
	raw, _ := json.Marshal(volDiskConfig(d, 2, vmRateLimitsFor("sbx_p"))["rate_limiter_config"])
	if want := `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":2000000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":50000}}`; string(raw) != want {
		t.Errorf("hot-plug after a restart: %s, want %s", raw, want)
	}
	restartAgent()
	if got := voldGuestDiskBps("sbx_p"); got != 2_000_000_000 {
		t.Errorf("vold child (no agent memory) read %d B/s, want 2000000000", got)
	}
	if got := voldGuestDiskBps("sbx_none"); got != 0 {
		t.Errorf("vold for a sandbox without an override = %d, want 0 (the host's)", got)
	}

	noteSandboxDiskLimits("sandbox.start", "sbx_p", json.RawMessage(`{"sandboxId":"sbx_p"}`))
	restartAgent()
	if got := vmRateLimitsFor("sbx_p"); got != vmRateLimitsFromEnv() {
		t.Errorf("a start without limits left them on disk: %+v", got)
	}

	noteFor(t, "sandbox.start", "sbx_p", `{"sandboxId":"sbx_p","diskLimits":{"mbps":900}}`)
	forgetSandboxDiskLimits("sbx_p")
	restartAgent()
	if _, err := os.Stat(diskLimitsFile("sbx_p")); !os.IsNotExist(err) {
		t.Errorf("forget left %s (err %v)", diskLimitsFile("sbx_p"), err)
	}
	h := funcBody(t, srcOf(t, "main.go"), "func handle(")
	if !strings.Contains(h, `c.Op == "sandbox.delete_dir"`) || !strings.Contains(funcBody(t, srcOf(t, "main.go"), "func reapStaleVM("), "forgetSandboxDiskLimits(sandboxID)") {
		t.Error("delete_dir and the stale reap must forget the sandbox's disk limits")
	}
}

// runWriteback runs the baseline script for id on a fake root whose guest
// holds have (restored with the host's values, or an image's own), and
// returns the four writeback values it ends with.
func runWriteback(t *testing.T, id string, have guestWriteback) [4]string {
	t.Helper()
	r := t.TempDir()
	vm := filepath.Join(r, "proc", "sys", "vm")
	if err := os.MkdirAll(vm, 0o755); err != nil {
		t.Fatal(err)
	}
	keys := []string{"dirty_bytes", "dirty_background_bytes", "dirty_expire_centisecs", "dirty_writeback_centisecs"}
	for i, v := range []int64{have.HardBytes, have.BgBytes, have.ExpireCs, have.WakeupCs} {
		if err := os.WriteFile(filepath.Join(vm, keys[i]), []byte(fmt.Sprintf("%d\n", v)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(r, "proc", "cmdline"), []byte("console=ttyS0 sysctl.vm.dirty_bytes=1\n"), 0o644)
	cmd := exec.Command("sh", "-c", guestBaselineScript(id))
	cmd.Env = append(os.Environ(), "PT_BASELINE_ROOT="+r)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("baseline script: %v\n%s", err, out)
	}
	var got [4]string
	for i, k := range keys {
		b, _ := os.ReadFile(filepath.Join(vm, k))
		got[i] = strings.TrimSpace(string(b))
	}
	return got
}

func wbVals(w guestWriteback) [4]string {
	return [4]string{fmt.Sprint(w.HardBytes), fmt.Sprint(w.BgBytes), fmt.Sprint(w.ExpireCs), fmt.Sprint(w.WakeupCs)}
}

// What the guest is tuned to follows the sandbox's own disk rate, not the
// host's: the cold-boot cmdline, pt-guard's disk rate (re-written and the
// guard restarted when it differs), and the writeback limits a restored or
// resumed guest is brought to (raised from the host's values for a faster
// org, lowered for a slower one, an image's own tighter value kept).
func TestGuestTuningFollowsTheSandboxsDiskLimits(t *testing.T) {
	setProdRateEnv(t)
	useTempDataRoot(t)
	noteFor(t, "sandbox.start", "sbx_fast", `{"sandboxId":"sbx_fast","diskLimits":{"mbps":2000}}`)
	noteFor(t, "sandbox.start", "sbx_slow", `{"sandboxId":"sbx_slow","diskLimits":{"mbps":20}}`)
	host := guestWritebackFor(vmRateLimitsFromEnv())
	fast := guestWritebackFor(vmRateLimitsFor("sbx_fast"))
	slow := guestWritebackFor(vmRateLimitsFor("sbx_slow"))
	if fast.HardBytes <= host.HardBytes || slow.HardBytes >= host.HardBytes {
		t.Fatalf("writeback sizes do not follow the rate: host %+v fast %+v slow %+v", host, fast, slow)
	}

	if a := guestSysctlArgs(vmRateLimitsFor("sbx_fast")); !strings.Contains(a, fmt.Sprintf(" sysctl.vm.dirty_bytes=%d ", fast.HardBytes)) {
		t.Errorf("cold-boot cmdline for the fast org: %q, want dirty_bytes=%d", a, fast.HardBytes)
	}
	if !strings.Contains(funcBody(t, srcOf(t, "main.go"), "func startVMAt("), "guestKernelCmdline(netCmdline, rateLimits)") {
		t.Error("startVMAt's kernel cmdline is not sized to the sandbox's limits")
	}

	for id, bps := range map[string]int64{"sbx_fast": 2_000_000_000, "sbx_slow": 20_000_000, "sbx_plain": 200_000_000} {
		s := guestBaselineScript(id)
		if !strings.Contains(s, fmt.Sprintf("want=PT_GUARD_DISK_BPS=%d ", bps)) || !strings.Contains(s, `[ "$hc" != "$want" ]`) {
			t.Errorf("%s: pt-guard is not set to %d B/s, or not re-set when its conf differs", id, bps)
		}
	}
	if !strings.Contains(funcBody(t, srcOf(t, "guest_baseline.go"), "func applyGuestBaseline("), "guestBaselineScript(sandboxID)") {
		t.Error("the restore/resume baseline does not use the sandbox's limits")
	}

	if got := runWriteback(t, "sbx_fast", host); got != wbVals(fast) {
		t.Errorf("fast org restored at the host's values ended at %v, want %v", got, wbVals(fast))
	}
	if got := runWriteback(t, "sbx_slow", host); got != wbVals(slow) {
		t.Errorf("slow org restored at the host's values ended at %v, want %v", got, wbVals(slow))
	}
	if got := runWriteback(t, "sbx_plain", host); got != wbVals(host) {
		t.Errorf("no override: %v, want the host's %v unchanged", got, wbVals(host))
	}
	tight := host
	tight.HardBytes = 100 << 20
	if got := runWriteback(t, "sbx_fast", tight); got[0] != fmt.Sprint(100<<20) {
		t.Errorf("an image's own tighter dirty_bytes was raised: %v", got)
	}
	if host.scriptFrom(host) != host.script() {
		t.Error("without an override the writeback script is not today's")
	}
}
