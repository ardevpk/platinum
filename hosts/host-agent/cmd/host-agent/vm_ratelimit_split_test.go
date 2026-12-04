package main

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

// setVMNetEnv sets the shared NIC flag and the two per-direction ones ("" unsets);
// the disk flags are unset.
func setVMNetEnv(t *testing.T, net, rx, tx string) {
	t.Helper()
	setVMRateEnv(t, net, "", "")
	t.Setenv(envVMNetRxMbps, rx)
	t.Setenv(envVMNetTxMbps, tx)
}

const (
	netSpecBare = "tap=" + rlTap + ",mac=" + rlMac
	netSpec500  = netSpecBare + ",bw_size=62500000,bw_refill_time=1000"
	netSpec1000 = netSpecBare + ",bw_size=125000000,bw_refill_time=1000"
)

// Neither per-direction flag set (every host today): each falls back to
// PT_VM_NET_MBPS, CH gets exactly the spec it got before, and the TAP gets
// nothing.
func TestVMNetSplitUnsetFallsBackToTheSharedFlag(t *testing.T) {
	for _, tc := range []struct{ net, spec string }{
		{"", netSpecBare},
		{"0", netSpecBare},
		{"500", netSpec500},
		{"1000", netSpec1000},
		{"garbage", netSpecBare},
	} {
		for _, dir := range [][2]string{{"", ""}, {" ", "  "}} {
			setVMNetEnv(t, tc.net, dir[0], dir[1])
			lim := vmRateLimitsFromEnv()
			if lim.NetRxMbps != lim.NetTxMbps {
				t.Errorf("net=%q: rx %d != tx %d with neither per-direction flag set", tc.net, lim.NetRxMbps, lim.NetTxMbps)
			}
			if got := chNetSpec(rlTap, rlMac, lim); got != tc.spec {
				t.Errorf("net=%q: --net = %q, want %q", tc.net, got, tc.spec)
			}
			if cmds := lim.tapRateLimitCmds(rlTap); cmds != nil {
				t.Errorf("net=%q: TAP got tc commands %q, want none", tc.net, cmds)
			}
		}
	}
}

// Setting a direction to the shared value, or both to the same value, is the
// shared flag exactly: CH carries it and nothing touches the TAP.
func TestVMNetSplitEqualDirectionsAreTheSharedFlag(t *testing.T) {
	for _, tc := range []struct{ net, rx, tx string }{
		{"500", "500", ""},
		{"500", "", "500"},
		{"500", "500", "500"},
		{"", "500", "500"},
		{"200", "500", "500"},
	} {
		setVMNetEnv(t, tc.net, tc.rx, tc.tx)
		lim := vmRateLimitsFromEnv()
		if got := chNetSpec(rlTap, rlMac, lim); got != netSpec500 {
			t.Errorf("%+v: --net = %q, want %q", tc, got, netSpec500)
		}
		if cmds := lim.tapRateLimitCmds(rlTap); cmds != nil {
			t.Errorf("%+v: TAP got %q, want none", tc, cmds)
		}
	}
}

// RX raised above TX: CH carries RX (both ways), TX is held at its own value by
// a police action on the TAP's ingress with CH's bucket (rate, 1 s of burst).
func TestVMNetSplitRxAboveTx(t *testing.T) {
	setVMNetEnv(t, "500", "1000", "")
	lim := vmRateLimitsFromEnv()
	if want := (vmRateLimits{NetRxMbps: 1000, NetTxMbps: 500}); lim != want {
		t.Fatalf("limits = %+v, want %+v", lim, want)
	}
	if got, want := lim.netSplit(), (vmNetSplit{CHMbps: 1000, TapTxMbps: 500}); got != want {
		t.Errorf("split = %+v, want %+v", got, want)
	}
	if got := chNetSpec(rlTap, rlMac, lim); got != netSpec1000 {
		t.Errorf("--net = %q, want %q", got, netSpec1000)
	}
	want := []string{
		"qdisc add dev " + rlTap + " clsact",
		"filter add dev " + rlTap + " ingress pref 1 matchall action police rate 500000000bit burst 62500000 overhead 26 conform-exceed drop",
	}
	if got := lim.tapRateLimitCmds(rlTap); !reflect.DeepEqual(got, want) {
		t.Errorf("tc = %q\n want %q", got, want)
	}
}

// The other way round: TX above RX puts the police on the TAP's egress.
func TestVMNetSplitTxAboveRx(t *testing.T) {
	setVMNetEnv(t, "", "250", "700")
	lim := vmRateLimitsFromEnv()
	if got, want := lim.netSplit(), (vmNetSplit{CHMbps: 700, TapRxMbps: 250}); got != want {
		t.Errorf("split = %+v, want %+v", got, want)
	}
	want := []string{
		"qdisc add dev " + rlTap + " clsact",
		"filter add dev " + rlTap + " egress pref 1 matchall action police rate 250000000bit burst 31250000 overhead 12 conform-exceed drop",
	}
	if got := lim.tapRateLimitCmds(rlTap); !reflect.DeepEqual(got, want) {
		t.Errorf("tc = %q\n want %q", got, want)
	}
}

// An explicit 0 is unlimited in that direction: CH can then carry no cap at
// all (it would cap both), and the other direction goes wholly to the TAP.
func TestVMNetSplitExplicitZeroIsUnlimitedThatWay(t *testing.T) {
	setVMNetEnv(t, "500", "0", "")
	lim := vmRateLimitsFromEnv()
	if got, want := lim.netSplit(), (vmNetSplit{TapTxMbps: 500}); got != want {
		t.Errorf("rx=0: split = %+v, want %+v", got, want)
	}
	if got := chNetSpec(rlTap, rlMac, lim); got != netSpecBare {
		t.Errorf("rx=0: --net = %q, want no CH bucket %q", got, netSpecBare)
	}
	if got := lim.netRateLimiterJSON(); got != nil {
		t.Errorf("rx=0: restore limiter = %v, want nil", got)
	}
	cmds := lim.tapRateLimitCmds(rlTap)
	if len(cmds) != 2 || !strings.Contains(cmds[1], " ingress ") || !strings.Contains(cmds[1], "rate 500000000bit") {
		t.Errorf("rx=0: tc = %q, want TX policed at 500 Mb/s on ingress", cmds)
	}

	setVMNetEnv(t, "500", "", "0")
	lim = vmRateLimitsFromEnv()
	if got, want := lim.netSplit(), (vmNetSplit{TapRxMbps: 500}); got != want {
		t.Errorf("tx=0: split = %+v, want %+v", got, want)
	}

	// Both directions explicitly 0: as PT_VM_NET_MBPS unset.
	setVMNetEnv(t, "500", "0", "0")
	lim = vmRateLimitsFromEnv()
	if chNetSpec(rlTap, rlMac, lim) != netSpecBare || lim.tapRateLimitCmds(rlTap) != nil || lim.enabled() {
		t.Errorf("rx=tx=0: %+v, want no NIC limit anywhere", lim)
	}
}

// A per-direction value that is not a usable number never lifts a cap: it
// falls back to PT_VM_NET_MBPS (the shared flag's OFF-on-garbage stays as it
// was).
func TestVMNetSplitGarbageFallsBackNotOff(t *testing.T) {
	for _, bad := range []string{"fast", "-1", "1.5", "0x10", "1000001"} {
		setVMNetEnv(t, "500", "1000", bad)
		lim := vmRateLimitsFromEnv()
		if lim.NetTxMbps != 500 {
			t.Errorf("tx=%q: tx = %d, want the 500 fallback", bad, lim.NetTxMbps)
		}
		setVMNetEnv(t, "500", bad, "")
		if got := vmRateLimitsFromEnv(); got.NetRxMbps != 500 || got.tapRateLimitCmds(rlTap) != nil {
			t.Errorf("rx=%q: %+v, want both at the 500 fallback and no TAP rule", bad, got)
		}
	}
}

// TX never ends up looser than asked: across a grid of settings, the TX cap
// actually enforced (the tighter of CH and the TAP police) is exactly NetTxMbps.
func TestVMNetSplitTxEnforcedIsExactlyTx(t *testing.T) {
	vals := []uint64{0, 100, 250, 500, 700, 1000}
	eff := func(a, b uint64) uint64 { // tighter of two caps, 0 = none
		switch {
		case a == 0:
			return b
		case b == 0 || a < b:
			return a
		}
		return b
	}
	for _, rx := range vals {
		for _, tx := range vals {
			s := (vmRateLimits{NetRxMbps: rx, NetTxMbps: tx}).netSplit()
			if got := eff(s.CHMbps, s.TapTxMbps); got != tx {
				t.Errorf("rx=%d tx=%d: TX enforced at %d (split %+v)", rx, tx, got, s)
			}
			if got := eff(s.CHMbps, s.TapRxMbps); got != rx {
				t.Errorf("rx=%d tx=%d: RX enforced at %d (split %+v)", rx, tx, got, s)
			}
		}
	}
}

// Restores: the snapshot's NIC limiter is CH's half of the split (the higher
// value); the TAP half comes with the TAP, which every restore re-creates.
func TestVMNetSplitSnapConfigCarriesTheCHHalf(t *testing.T) {
	c := decodeRL(t, []byte(rlSnapConfig))
	applyVMRateLimitsToSnapConfig(c, vmRateLimits{NetRxMbps: 1000, NetTxMbps: 500})
	if got, want := rlOf(t, c["net"].([]any)[0]), `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":125000000},"ops":null}`; got != want {
		t.Errorf("net rate_limiter_config = %s, want %s", got, want)
	}
	c = decodeRL(t, []byte(rlSnapConfig))
	applyVMRateLimitsToSnapConfig(c, vmRateLimits{NetRxMbps: 0, NetTxMbps: 500})
	if got := rlOf(t, c["net"].([]any)[0]); got != "null" {
		t.Errorf("rx unlimited: net rate_limiter_config = %s, want null", got)
	}
}

// applyTapRateLimit runs tc only for a split, and a tc failure fails the TAP.
func TestApplyTapRateLimitRunsOnlyForASplit(t *testing.T) {
	var calls [][]string
	var fail error
	old := tcBatch
	tcBatch = func(lines []string) ([]byte, error) {
		calls = append(calls, lines)
		return []byte("boom"), fail
	}
	t.Cleanup(func() { tcBatch = old })

	setVMNetEnv(t, "500", "", "")
	if err := applyTapRateLimit(rlTap); err != nil || len(calls) != 0 {
		t.Fatalf("no split: err=%v calls=%q, want no tc at all", err, calls)
	}
	setVMNetEnv(t, "500", "1000", "")
	if err := applyTapRateLimit(rlTap); err != nil || len(calls) != 1 || len(calls[0]) != 2 {
		t.Fatalf("split: err=%v calls=%q, want one batch of 2", err, calls)
	}
	fail = errors.New("exit status 2")
	if err := applyTapRateLimit(rlTap); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Errorf("tc failure: err=%v, want it returned with tc's output", err)
	}
}

// Every TAP a VM runs on is made by createTapLink (boot, resume) or
// setupTAPDetached (clone restore); both must put the TAP half on.
func TestEveryTapCreationAppliesTheSplitCap(t *testing.T) {
	src := srcOf(t, "network.go")
	for _, fn := range []string{"func createTapLink(", "func setupTAPDetached("} {
		if !strings.Contains(funcBody(t, src, fn), "applyTapRateLimit(tapName)") {
			t.Errorf("%s does not call applyTapRateLimit", fn)
		}
	}
}

// The TAP police charges each packet what CH's bucket charges it: the frame
// plus the 12-byte virtio-net header. tc counts an ingress packet without its
// 14-byte Ethernet header and an egress one with it, so ingress (guest TX)
// adds 26 and egress (guest RX) 12. Without it a TX police passed far more
// small packets per second than CH would at the same rate.
func TestVMNetSplitPoliceChargesLikeCH(t *testing.T) {
	for _, c := range []struct{ net, rx, tx string }{
		{"500", "700", ""}, {"500", "1000", ""}, {"500", "0", ""},
		{"", "250", "700"}, {"500", "", "0"}, {"100", "900", "50"},
	} {
		setVMNetEnv(t, c.net, c.rx, c.tx)
		for _, line := range vmRateLimitsFromEnv().tapRateLimitCmds(rlTap) {
			switch {
			case strings.Contains(line, " ingress ") && !strings.Contains(line, " overhead 26 "):
				t.Errorf("%+v: ingress police %q lacks overhead 26", c, line)
			case strings.Contains(line, " egress ") && !strings.Contains(line, " overhead 12 "):
				t.Errorf("%+v: egress police %q lacks overhead 12", c, line)
			}
		}
	}
}
