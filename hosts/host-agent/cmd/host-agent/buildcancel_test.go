package main

import (
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestStreamerLineBoundaries proves the log streamer flushes on LINE boundaries
// mid-build (so per-chunk redaction/phase-detection never split a secret or marker),
// and that the FINAL flush ships a trailing partial line. A build prints lines with
// no trailing newline on the last one; the sink must receive whole lines each tick
// and the leftover partial only at the end. We drive real output through
// runLowPrioBuildTemplate via `printf` and assert the reassembled stream is intact
// and every non-final chunk ends in '\n'.
func TestStreamerLineBoundaries(t *testing.T) {
	// printf emits three '\n'-terminated lines then a partial line with NO newline.
	cmd := exec.Command("printf", "line-one\nline-two\nline-three\npartial-no-newline")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	var mu sync.Mutex
	var chunks [][]byte
	sink := func(b []byte) {
		mu.Lock()
		cp := make([]byte, len(b))
		copy(cp, b)
		chunks = append(chunks, cp)
		mu.Unlock()
	}

	out, err := runLowPrioBuildTemplate("tpl_stream", sink, cmd)
	if err != nil {
		t.Fatalf("run: %v", err)
	}

	mu.Lock()
	got := chunks
	mu.Unlock()

	// The reassembled stream must equal the full output — nothing dropped/duplicated.
	var sb strings.Builder
	for i, c := range got {
		sb.Write(c)
		// Every chunk EXCEPT the last must end in a newline (line-boundary flush).
		// The last chunk carries the trailing partial line (final flush).
		if i < len(got)-1 && (len(c) == 0 || c[len(c)-1] != '\n') {
			t.Errorf("non-final chunk %d does not end in newline: %q", i, string(c))
		}
	}
	if sb.String() != string(out) {
		t.Errorf("reassembled stream %q != build output %q", sb.String(), string(out))
	}
	if !strings.Contains(sb.String(), "partial-no-newline") {
		t.Error("final flush dropped the trailing partial line")
	}
}

// TestBuildTemplatePGIndex proves the templateId → build-pgroup index that
// template.build_cancel relies on: register indexes a pgid under its templateId,
// cancelTemplateBuild reports how many pgroups it targeted, and unregister removes
// the entry (and drops the template key once empty so the map can't grow forever).
// We use a high, definitely-dead pgid so cancelTemplateBuild's SIGKILL is a
// harmless no-op — this test exercises the BOOKKEEPING, not real process kills.
func TestBuildTemplatePGIndex(t *testing.T) {
	// A pgid that no process group owns → Kill errors, which cancel ignores.
	const pgid = 2_000_000_000
	const tpl = "tpl_cancel_test"

	// Unknown template → nothing to cancel, count 0.
	if n := cancelTemplateBuild(tpl); n != 0 {
		t.Fatalf("cancel of unregistered template: got %d, want 0", n)
	}
	// Empty templateId is always a no-op.
	if n := cancelTemplateBuild(""); n != 0 {
		t.Fatalf("cancel of empty templateId: got %d, want 0", n)
	}

	registerBuildPG(pgid, tpl)
	buildPGMu.Lock()
	_, hasPG := buildPGs[pgid]
	_, hasTpl := buildTplPGs[tpl][pgid]
	buildPGMu.Unlock()
	if !hasPG || !hasTpl {
		t.Fatalf("after register: buildPGs=%v buildTplPGs=%v", hasPG, hasTpl)
	}

	// Cancel targets exactly the one registered pgroup.
	if n := cancelTemplateBuild(tpl); n != 1 {
		t.Fatalf("cancel of registered template: got %d, want 1", n)
	}

	// Unregister drops both the pgid and the now-empty template key.
	unregisterBuildPG(pgid, tpl)
	buildPGMu.Lock()
	_, stillPG := buildPGs[pgid]
	_, stillTplKey := buildTplPGs[tpl]
	buildPGMu.Unlock()
	if stillPG {
		t.Fatal("unregister left the pgid in buildPGs")
	}
	if stillTplKey {
		t.Fatal("unregister left an empty template key in buildTplPGs (map would leak)")
	}

	// A template with a "" id must never be indexed (register is a no-op for it).
	registerBuildPG(pgid, "")
	buildPGMu.Lock()
	_, emptyIndexed := buildTplPGs[""]
	buildPGMu.Unlock()
	unregisterBuildPG(pgid, "") // cleanup buildPGs
	if emptyIndexed {
		t.Fatal("registerBuildPG indexed an empty templateId")
	}
}

// TestDescendantPIDsCrossesProcessGroup is the regression for the prod cancel bug:
// a build's RUN step runs in its OWN process group (podman build → buildah-oci-runtime
// → `sh -c …`), so a pgroup SIGKILL misses it — the container kept compiling after
// "cancel". cancelTemplateBuild now kills the descendant TREE by PPID, which crosses
// group boundaries. This proves descendantPIDs finds a grandchild that put itself in
// a different process group (setsid), exactly the buildah-RUN-step shape.
func TestDescendantPIDsCrossesProcessGroup(t *testing.T) {
	// A shell that spawns a child in a NEW session+group (setsid), then waits. The
	// grandchild (sleep) is a descendant by PPID but NOT in our process group.
	parent := exec.Command("sh", "-c", "setsid sleep 30 & echo $! ; wait")
	parent.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, _ := parent.StdoutPipe()
	if err := parent.Start(); err != nil {
		t.Skipf("cannot start helper (sandbox?): %v", err)
	}
	defer func() {
		for _, p := range descendantPIDs(parent.Process.Pid) {
			_ = syscall.Kill(p, syscall.SIGKILL)
		}
		_ = syscall.Kill(parent.Process.Pid, syscall.SIGKILL)
		_, _ = parent.Process.Wait()
	}()

	buf := make([]byte, 64)
	n, _ := stdout.Read(buf)
	childPid, err := strconv.Atoi(strings.TrimSpace(string(buf[:n])))
	if err != nil {
		t.Skipf("could not read child pid (%q): %v", string(buf[:n]), err)
	}
	time.Sleep(200 * time.Millisecond) // let the grandchild appear in /proc

	got := descendantPIDs(parent.Process.Pid)
	haveParent, haveChild := false, false
	for _, p := range got {
		if p == parent.Process.Pid {
			haveParent = true
		}
		if p == childPid {
			haveChild = true
		}
	}
	if !haveParent {
		t.Errorf("descendantPIDs missing the root pid %d: %v", parent.Process.Pid, got)
	}
	if !haveChild {
		t.Errorf("descendantPIDs missed the setsid grandchild %d (the escaped-group RUN-step shape): %v", childPid, got)
	}
	if pp := readPPID(childPid); pp <= 0 {
		t.Errorf("readPPID(%d) = %d, want a real parent pid", childPid, pp)
	}
}

// TestLastNewline covers the line-boundary helper the streamer flushes on.
func TestLastNewline(t *testing.T) {
	cases := []struct {
		in   string
		want int
	}{
		{"", -1},
		{"no newline here", -1},
		{"one line\n", 8},
		{"a\nb\nc", 3},
		{"\n", 0},
		{"trailing\ntext", 8},
	}
	for _, c := range cases {
		if got := lastNewline([]byte(c.in)); got != c.want {
			t.Errorf("lastNewline(%q) = %d, want %d", c.in, got, c.want)
		}
	}
}

// TestDerivePhase locks in the coarse phase labels the panel shows so a slow build
// reads as a recognisable step, not a wall of logs. Only the keyword→phase mapping
// is asserted (order-sensitive: later, more-specific phases win).
func TestDerivePhase(t *testing.T) {
	cases := []struct {
		chunk string
		want  string
	}{
		{"Trying to pull docker.io/library/python...", "Pulling base image"},
		{"Copying blob sha256:abc", "Pulling base image"},
		{"Get:5 http://deb.debian.org bookworm/main amd64 curl", "Installing apt packages"},
		{"Setting up ca-certificates (20230311)", "Installing apt packages"},
		{"Collecting numpy\nDownloading numpy-1.26.0.whl", "Installing pip packages"},
		{"Running pip install -r requirements.txt", "Installing pip packages"},
		{"added 231 packages via pnpm", "Installing node packages"},
		{"Cloning into 'repo'...", "Fetching source"},
		{"mkfs.ext4 -d rootfs 6144M", "Baking rootfs"},
		{"---- template-from-docker.sh ----", "Baking rootfs"},
		{"waitGuestReady: booting the built image", "Boot-testing the image"},
		{"warming opencode sqlite migration", "Warming OpenCode"},
		{"", ""}, // nothing recognisable → keep previous phase (empty)
		{"some unrelated noise line", ""},
	}
	for _, c := range cases {
		if got := derivePhase(c.chunk); got != c.want {
			t.Errorf("derivePhase(%q) = %q, want %q", c.chunk, got, c.want)
		}
	}
}
