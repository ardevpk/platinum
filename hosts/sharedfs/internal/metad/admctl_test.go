package metad

import (
	"testing"
	"time"
)

// admRun feeds samples to a fresh controller driving one limit (lo 8, hi
// 32, starting at start) and returns the limit after each tick.
func admRun(start int64, samples []admSample) []int64 {
	var c admCtl
	var a aimd
	a.init(start, 8, 32)
	out := make([]int64, 0, len(samples))
	for _, s := range samples {
		switch c.step(s) {
		case admGrow:
			a.inc()
		case admShrink:
			a.dec()
		}
		out = append(out, a.limit())
	}
	return out
}

func steady(lat time.Duration, n int) []admSample {
	s := make([]admSample, n)
	for i := range s {
		s[i] = admSample{lat: lat}
	}
	return s
}

func ms(n int) time.Duration { return time.Duration(n) * time.Millisecond }

// A commit latency near but under the target, with no sign of saturation
// (renews fast, no group out of time), is a store keeping up: the limits
// climb from the floor to the top and stay there. Under the old rule
// (shrink above 300 ms, grow only below 150 ms) this load sat at the floor.
func TestAdmissionGrowsUnderSteadyCommits(t *testing.T) {
	for _, lat := range []time.Duration{ms(20), ms(150), ms(250), ms(290)} {
		got := admRun(8, steady(lat, 50))
		if got[len(got)-1] != 32 {
			t.Errorf("steady %v: limit %v, want 32 (top)", lat, got)
		}
	}
	// within the band above the target (300-375 ms, on a store whose
	// floor is 100 ms): hold where it is, neither up nor down
	got := admRun(16, append(steady(ms(100), 1), steady(ms(320), 100)...))
	for _, v := range got[1:] {
		if v != got[0] {
			t.Fatalf("steady 320 ms: limit moved %v, want %d throughout", got, got[0])
		}
	}
	// a short spike above the band does not shrink it
	s := append(steady(ms(250), 20), steady(ms(900), admHotFor-1)...)
	s = append(s, steady(ms(250), 5)...)
	got = admRun(32, s)
	for _, v := range got {
		if v != 32 {
			t.Fatalf("short spike: limit moved %v, want 32 throughout", got)
		}
	}
}

// Real overload: commit latency climbing well past the band and staying
// there shrinks the limits to their floor; a renew over renewBound/2 or a
// lease group that ran out of time shrinks them at once.
func TestAdmissionShrinksUnderOverload(t *testing.T) {
	s := steady(ms(100), 5) // a fast floor: target 300 ms
	for i := 0; i < 60; i++ {
		s = append(s, admSample{lat: ms(500 + 30*i)})
	}
	got := admRun(32, s)
	if got[len(got)-1] != 8 {
		t.Errorf("rising overload: limit %v, want 8 (floor)", got)
	}
	got = admRun(32, append(steady(ms(100), 5), admSample{lat: ms(100), renewMax: renewBound/2 + time.Millisecond}))
	if got[len(got)-1] != 24 {
		t.Errorf("slow renew: limit %v, want 24", got)
	}
	got = admRun(32, append(steady(ms(100), 5), admSample{lat: ms(100), timeouts: 1}))
	if got[len(got)-1] != 24 {
		t.Errorf("group out of time: limit %v, want 24", got)
	}
}

// After a shrink the latency takes a while to follow; while it is coming
// down the controller waits instead of shrinking again.
func TestAdmissionWaitsWhileLatencyFalls(t *testing.T) {
	s := steady(ms(100), 5)
	s = append(s, steady(ms(1000), admHotFor)...) // one shrink at the end
	for i := 0; i < 20; i++ {
		s = append(s, admSample{lat: ms(950 - 25*i)}) // falling, still above the band
	}
	got := admRun(32, s)
	if got[len(got)-1] != 24 {
		t.Errorf("falling after a shrink: limit %v, want 24 (one shrink)", got)
	}
}

// A store that is slow even unloaded (a long round trip) is judged against
// its own floor: a steady 500 ms commit is its normal, not overload.
func TestAdmissionTargetFollowsStoreFloor(t *testing.T) {
	got := admRun(8, steady(ms(500), 50))
	if got[len(got)-1] != 32 {
		t.Errorf("steady 500 ms from the start: limit %v, want 32", got)
	}
	// capped at renewBound/2: far above it is overload whatever the floor
	s := append(steady(ms(500), 5), steady(ms(1500), 40)...)
	got = admRun(32, s)
	if got[len(got)-1] != 8 {
		t.Errorf("1.5 s commits: limit %v, want 8", got)
	}
}

// A store that saturates: each group transaction in flight adds 100 ms to
// the commit (32 in flight: 3.2 s), and a renew waits about one commit
// behind them. The offered load ramps up by one transaction per tick to
// twice the top limit; the controller, starting at the top, keeps every
// renew (answered or in flight) under renewBound and settles near the floor.
func TestAdmissionSaturatedStoreKeepsRenewsInBound(t *testing.T) {
	for _, ramp := range []int{1, 4} { // transactions added per tick
		var c admCtl
		var a aimd
		a.init(32, 8, 32)
		ewma := time.Duration(0)
		var worst time.Duration
		for tick := 0; tick < 300; tick++ { // 60 s
			inflight := min(a.limit(), int64(min(64, ramp*tick)))
			inst := 20*time.Millisecond + time.Duration(inflight)*100*time.Millisecond
			// the commit EWMA follows with a lag
			if ewma == 0 {
				ewma = inst
			} else {
				ewma += (inst - ewma) / 4
			}
			renew := inst // one commit behind the group in progress
			worst = max(worst, renew)
			switch c.step(admSample{lat: ewma, renewMax: renew}) {
			case admGrow:
				a.inc()
			case admShrink:
				a.dec()
			}
		}
		if worst >= renewBound {
			t.Errorf("ramp %d/tick: a renew took %v, bound %v", ramp, worst, renewBound)
		}
		if a.limit() > 12 {
			t.Errorf("ramp %d/tick: limit %d, want near the floor (8)", ramp, a.limit())
		}
		t.Logf("ramp %d/tick: worst renew %v, limit %d", ramp, worst, a.limit())
	}
}

// Renews getting slower tick after tick past renewBound/4 shrink the limits
// before any renew crosses renewBound/2.
func TestAdmissionShrinksOnRisingRenews(t *testing.T) {
	s := steady(ms(100), 5)
	for _, r := range []int{600, 700} {
		s = append(s, admSample{lat: ms(100), renewMax: ms(r)})
	}
	got := admRun(32, s)
	if got[len(got)-1] != 24 {
		t.Errorf("rising renews: limit %v, want 24", got)
	}
	// slow but steady renews below renewBound/2 do not shrink by themselves
	s = steady(ms(100), 5)
	for i := 0; i < 10; i++ {
		s = append(s, admSample{lat: ms(100), renewMax: ms(600)})
	}
	got = admRun(32, s)
	if got[len(got)-1] != 32 {
		t.Errorf("steady 600 ms renews: limit %v, want 32", got)
	}
}
