package main

// Live end-to-end smoke test for the host-agent error-tracking path. It fires a
// batch of realistic, DISTINCT error paths plus a guarded panic through the real
// observability.go functions (initObservability / captureErr / guard /
// obsFilterNoise / flushObservability) at a live Sentry-compatible DSN, so an
// operator can eyeball the dashboard end-to-end after a rollout.
//
// Skipped unless PT_LIVE_SENTRY=1, because it egresses to an external endpoint —
// plain `go test` stays hermetic. Run it (ideally ON a host, so the tags are
// real):
//
//   PT_LIVE_SENTRY=1 PT_SENTRY_DSN=<dsn> PT_SENTRY_ENV=smoke \
//   PT_SMOKE_HOST_ID=host_xxx PT_SMOKE_REGION=fr-par-2 \
//   ./host-agent.test -test.run TestLiveSentrySmoke -test.v
//
// (build the runnable binary with: go test -c ./cmd/host-agent/)

import (
	"errors"
	"fmt"
	"os"
	"testing"
	"time"
)

func obsEnvOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func TestLiveSentrySmoke(t *testing.T) {
	if os.Getenv("PT_LIVE_SENTRY") != "1" {
		t.Skip("set PT_LIVE_SENTRY=1 (and PT_SENTRY_DSN) to fire live errors")
	}
	if os.Getenv("PT_SENTRY_DSN") == "" {
		t.Fatal("PT_LIVE_SENTRY=1 but PT_SENTRY_DSN is empty")
	}

	host := obsEnvOr("PT_SMOKE_HOST_ID", "host-smoke-local")
	region := obsEnvOr("PT_SMOKE_REGION", "fr-par-2")
	release := "smoke-" + time.Now().UTC().Format("20060102-150405")
	initObservability(release, host, region)
	if !obsEnabled {
		t.Fatal("initObservability did not enable — check PT_SENTRY_DSN")
	}
	defer flushObservability()

	// 1. A spread of REAL, distinct host-agent error paths. Each distinct
	// message is a separate issue in the dashboard; the tags let an operator
	// tell them apart (which host, which sandbox, which subsystem).
	shots := []struct {
		err   error
		where string
		kv    map[string]string
	}{
		{errors.New("template materialize failed: CAS chunk missing sha256:8f3a1c"), "template.materialize", map[string]string{"template": "python-3.12", "sandbox": "sbx_smoke_01"}},
		{fmt.Errorf("vsock dial cid=%d port=%d: %w", 3, 18047, errors.New("no route to guest")), "vsock.dial", map[string]string{"vm": "vm_smoke_02"}},
		{errors.New("host command exec exited 137 (OOM-killed by cgroup)"), "command.exec", map[string]string{"cmd": "build", "exit": "137"}},
		{errors.New("snapshot restore rejected: VM is not Paused"), "sandbox.restore", map[string]string{"sandbox": "sbx_smoke_03"}},
		{errors.New("grow rootfs truncate: no space left on device"), "sandbox.disk", map[string]string{"sandbox": "sbx_smoke_04"}},
		{errors.New("CH refused GPU device: IOMMU group not viable"), "gpu.passthrough", map[string]string{"sku": "L4-1-24G"}},
		{errors.New("template boot test failed after 3 attempts"), "template.boot", map[string]string{"template": "debian-12"}},
		{errors.New("egress policy apply: nft rule load failed"), "net.egress", map[string]string{"sandbox": "sbx_smoke_05"}},
	}
	for i, s := range shots {
		captureErr(s.err, s.where, s.kv)
		t.Logf("fired [%d/%d] where=%s: %v", i+1, len(shots), s.where, s.err)
	}

	// 2. Noise MUST be dropped by the BeforeSend filter. Fire one and confirm it
	// does NOT show in the dashboard — that absence is the passing signal.
	captureErr(errors.New("poll CP: context deadline exceeded"), "poll", nil)
	t.Log("fired 1 NOISE error (context deadline exceeded) — expected FILTERED, must NOT appear")

	// 3. The panic path via guard(): it reports at fatal level and RE-PANICS to
	// preserve crash semantics. Swallow the re-panic so the test survives, but
	// the fatal report still egresses.
	func() {
		defer func() {
			if r := recover(); r == nil {
				t.Error("guard did not re-panic — crash semantics not preserved")
			}
		}()
		defer guard("live-smoke-goroutine")
		panic("simulated host-agent goroutine panic (live smoke)")
	}()
	t.Log("fired 1 GUARDED PANIC (fatal) — verified guard re-panicked")

	t.Logf("done: %d distinct errors + 1 filtered-noise + 1 fatal panic, release=%s host=%s region=%s",
		len(shots), release, host, region)
}
