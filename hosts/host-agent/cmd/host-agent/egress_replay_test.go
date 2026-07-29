package main

import (
	"strings"
	"testing"
)

// Source fences for the host half of the egress-policy replay.
//
// The control plane splices the sandbox's stored policy into every command that
// hands the guest a fresh TAP (apps/api/src/hostCommandPolicy.ts, OP_TAP_CLASS).
// That is worth nothing unless THIS side reads it: a handler that drops the
// `egress` field on the floor boots the guest with no per-sandbox nft chain,
// which is exactly the fail-open the replay exists to close — and it is
// invisible, because the control plane still reports the policy.
//
// Neither half can be exercised here (both need /dev/kvm, root and a bridge),
// so these are source fences over the wiring, in the style of l2iso_test.go.

// Every op whose handler ends up creating a TAP. Mirrors the 'fresh-tap' half
// of OP_TAP_CLASS on the control-plane side; the two lists must not drift.
var freshTapOps = []string{
	"sandbox.create",              // startVM
	"sandbox.restore_clone",       // restoreClone
	"sandbox.start",               // loadAndResume
	"sandbox.restore",             // restoreVM
	"sandbox.clone",               // restoreVM(clone=true)
	"sandbox.resize_boot",         // startVM off the preserved overlay
	"sandbox.restore_from_backup", // startVM off the restored rootfs
}

// caseBody returns the body of `case "<op>":` in the command switch.
func caseBody(t *testing.T, src, op string) string {
	t.Helper()
	start := strings.Index(src, "\tcase \""+op+"\":")
	if start < 0 {
		t.Fatalf("no handler for op %q in the command switch", op)
	}
	rest := src[start+1:]
	if end := strings.Index(rest, "\n\tcase \""); end >= 0 { // next case at the same indent
		rest = rest[:end]
	}
	return rest
}

// A fresh-TAP handler that ignores the `egress` field silently downgrades a
// locked-down sandbox to open egress on that transition.
func TestEveryFreshTapHandlerAcceptsTheEgressPolicy(t *testing.T) {
	src := srcOf(t, "main.go")
	for _, op := range freshTapOps {
		body := caseBody(t, src, op)
		if !strings.Contains(body, `json:"egress,omitempty"`) {
			t.Errorf("%s hands the guest a fresh TAP but its payload struct has no egress field — "+
				"a sandbox with a locked-down policy comes back on this path with OPEN egress", op)
		}
		if !strings.Contains(body, "setPendingEgress(p.SandboxID, *p.Egress)") {
			t.Errorf("%s parses the policy but never stages it; the TAP-creating call reads it via takePendingEgress", op)
		}
		if !strings.Contains(body, "defer clearPendingEgress(p.SandboxID)") {
			t.Errorf("%s must clear its staged policy when the command completes, or it leaks into a later op", op)
		}
	}
}

// funcBody returns the body of a top-level func (its closing brace is the first
// `}` back at column 0).
func funcBody(t *testing.T, src, decl string) string {
	t.Helper()
	i := strings.Index(src, decl)
	if i < 0 {
		t.Fatalf("%s not found", decl)
	}
	body := src[i:]
	if j := strings.Index(body, "\n}\n"); j > 0 {
		body = body[:j]
	}
	return body
}

// Every function that creates a TAP must consume the staged policy, and must do
// it before the guest has a live path to the network. A policy installed after
// that has already lost: the guest had unfiltered egress for the width of its
// own boot.
//
// The gate differs by path. The cold/restore paths install the policy before
// cloud-hypervisor is even launched. The warm-fork path (restoreClone) launches
// CH first by necessity — it has to talk to the guest to move it onto its new
// address — but keeps the TAP DETACHED from the bridge until afterwards, so
// there the gate is the bridge join.
func TestTapCreatingPathsApplyThePolicyBeforeTheGuestCanReachTheNetwork(t *testing.T) {
	for _, tc := range []struct{ file, decl, gate string }{
		{"main.go", "func startVM(", "launchCH("},
		{"pause.go", "func loadAndResume(", "launchCH("},
		{"snapshot.go", "func restoreVM(", "launchCH("},
		{"snapshot.go", "func restoreClone(", "attachTAPBridge("},
	} {
		fn := funcBody(t, srcOf(t, tc.file), tc.decl)
		take := strings.Index(fn, "takePendingEgress(")
		apply := strings.Index(fn, "applyEgressPolicyToTap(")
		if take < 0 || apply < 0 {
			t.Errorf("%s %s creates a TAP but never applies the staged egress policy (take=%d apply=%d)",
				tc.file, tc.decl, take, apply)
			continue
		}
		gate := strings.Index(fn, tc.gate)
		if gate < 0 {
			t.Fatalf("%s %s: gate %q not found — this fence needs updating", tc.file, tc.decl, tc.gate)
		}
		if apply > gate {
			t.Errorf("%s %s applies the policy AFTER %s, leaving the guest unfiltered until it lands",
				tc.file, tc.decl, tc.gate)
		}
	}
}

// A failed apply must fail the boot, never fall through to a running guest with
// no policy: a caller who asked for a locked sandbox and got an open one is
// strictly worse off than one who got an error.
func TestPolicyApplyFailureFailsTheBoot(t *testing.T) {
	// Any of these means the half-configured VM/TAP is being torn down rather
	// than left running with no chain on it.
	cleanups := []string{"teardownTAP(", "stopVM(", "cleanupTap(", "cleanupNet("}
	// The function itself lives in egress.go, so every hit in these three files
	// is a call site.
	for _, file := range []string{"main.go", "pause.go", "snapshot.go"} {
		calls := strings.Split(srcOf(t, file), "applyEgressPolicyToTap(")[1:]
		if len(calls) == 0 {
			t.Errorf("%s: no applyEgressPolicyToTap call site found — did a boot path lose its policy apply?", file)
		}
		for _, c := range calls {
			block := c
			if len(block) > 400 {
				block = block[:400]
			}
			if !strings.Contains(block, "return") {
				t.Errorf("%s: a failed egress apply must abort the boot, not continue with an unfiltered guest:\n%s", file, block)
			}
			if !containsAny(block, cleanups) {
				t.Errorf("%s: a failed egress apply must tear the half-configured VM/TAP down:\n%s", file, block)
			}
		}
	}
}

func containsAny(s string, subs []string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}
