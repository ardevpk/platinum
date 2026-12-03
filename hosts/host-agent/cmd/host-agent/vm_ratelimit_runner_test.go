package main

import (
	"strings"
	"testing"
)

// A runner VM's disks get PT_VM_RUNNER_DISK_MULT times the host's caps (4 when
// unset); its NIC keeps the host's cap; any other sandbox is unchanged.
func TestRunnerVMDiskLimitsScale(t *testing.T) {
	setVMRateEnv(t, "500", "200", "10000")
	const runner, plain = "sbx_runner_rl_test", "sbx_plain_rl_test"
	noteIOClass(runner, ioClassRunner)
	noteIOClass(plain, "")
	t.Cleanup(func() { noteIOClass(runner, ""); noteIOClass(plain, "") })

	host := vmRateLimits{NetMbps: 500, DiskMBps: 200, DiskIOPS: 10000}
	for _, tc := range []struct {
		mult string
		want vmRateLimits
	}{
		{"", vmRateLimits{NetMbps: 500, DiskMBps: 800, DiskIOPS: 40000}},
		{"1", host},
		{"0", vmRateLimits{NetMbps: 500}},
		{"10", vmRateLimits{NetMbps: 500, DiskMBps: 2000, DiskIOPS: 100000}},
		{"fast", host},
		{"-2", host},
		{"1001", host},
	} {
		t.Run("mult="+tc.mult, func(t *testing.T) {
			t.Setenv(envVMRunnerDiskMult, tc.mult)
			if got := vmRateLimitsFor(runner); got != tc.want {
				t.Errorf("runner limits = %+v, want %+v", got, tc.want)
			}
			if got := vmRateLimitsFor(plain); got != host {
				t.Errorf("ordinary sandbox limits = %+v, want the host's %+v", got, host)
			}
		})
	}
}

// With the host's disk limits off, a runner VM is unlimited too (a multiple of
// no limit), so the CH arguments stay exactly as they were.
func TestRunnerVMWithHostLimitsOffIsUnchanged(t *testing.T) {
	setVMRateEnv(t, "", "", "")
	t.Setenv(envVMRunnerDiskMult, "")
	const runner = "sbx_runner_rl_off"
	noteIOClass(runner, ioClassRunner)
	t.Cleanup(func() { noteIOClass(runner, "") })
	lim := vmRateLimitsFor(runner)
	if lim.enabled() {
		t.Fatalf("limits = %+v, want all off", lim)
	}
	if got := withDiskRateLimits([]string{rlRoot}, lim); got[0] != rlRoot {
		t.Errorf("--disk = %q, want today's %q", got[0], rlRoot)
	}
}

// Only the create payload's "runner" marks a runner VM; an unknown class, or
// a delete, leaves an ordinary sandbox.
func TestIOClassOnlyRunnerAndForgottenOnDelete(t *testing.T) {
	const id = "sbx_ioclass_test"
	t.Cleanup(func() { noteIOClass(id, "") })
	noteIOClass(id, "Runner")
	if isRunnerVM(id) {
		t.Error("a class other than exactly \"runner\" marked a runner VM")
	}
	noteIOClass(id, ioClassRunner)
	if !isRunnerVM(id) {
		t.Fatal("ioClass runner not recorded")
	}
	noteIOClass(id, "")
	if isRunnerVM(id) {
		t.Error("ioClass outlived the forget")
	}
	src := srcOf(t, "main.go")
	if !strings.Contains(src, "noteIOClass(p.SandboxID, p.IOClass)") {
		t.Error("sandbox.create no longer records the payload's ioClass")
	}
	if !strings.Contains(src, `noteIOClass(p.SandboxID, "")`) {
		t.Error("sandbox.delete no longer forgets the sandbox's ioClass")
	}
}
