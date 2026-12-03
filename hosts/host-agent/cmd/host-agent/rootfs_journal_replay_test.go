package main

import (
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func writeSuperblock(t *testing.T, magic uint16, incompat uint32) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "img")
	b := make([]byte, 4096)
	binary.LittleEndian.PutUint16(b[1024+0x38:], magic)
	binary.LittleEndian.PutUint32(b[1024+0x60:], incompat)
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExt4NeedsRecoveryReadsTheSuperblockFlag(t *testing.T) {
	if need, err := ext4NeedsRecovery(writeSuperblock(t, 0xEF53, 0x2c2)); err != nil || need {
		t.Fatalf("clean image: need=%v err=%v", need, err)
	}
	if need, err := ext4NeedsRecovery(writeSuperblock(t, 0xEF53, 0x2c2|ext4IncompatRecover)); err != nil || !need {
		t.Fatalf("needs_recovery image: need=%v err=%v", need, err)
	}
	if _, err := ext4NeedsRecovery(writeSuperblock(t, 0x1234, ext4IncompatRecover)); !errors.Is(err, errNotExt4) {
		t.Fatalf("not ext4: err=%v", err)
	}
}

func TestReplayRunsOnlyWhenTheJournalNeedsIt(t *testing.T) {
	prev := replayJournalRun
	t.Cleanup(func() { replayJournalRun = prev })
	calls := 0
	replayJournalRun = func(path string) (fsckOutcome, error) {
		calls++
		b, _ := os.ReadFile(path)
		binary.LittleEndian.PutUint32(b[1024+0x60:], binary.LittleEndian.Uint32(b[1024+0x60:])&^ext4IncompatRecover)
		return fsckOutcome{Repaired: true}, os.WriteFile(path, b, 0o644)
	}
	replayJournalBeforeOfflineWrite("sbx_test", writeSuperblock(t, 0xEF53, 0x2c2))
	if calls != 0 {
		t.Fatalf("a clean image was replayed (%d calls)", calls)
	}
	dirty := writeSuperblock(t, 0xEF53, 0x2c2|ext4IncompatRecover)
	replayJournalBeforeOfflineWrite("sbx_test", dirty)
	if need, _ := ext4NeedsRecovery(dirty); calls != 1 || need {
		t.Fatalf("dirty image: calls=%d still needs recovery=%v", calls, need)
	}
}

// The real tools: the e2fsck invocation clears needs_recovery on a real ext4 image.
func TestE2fsckJournalOnlyClearsNeedsRecovery(t *testing.T) {
	for _, tool := range []string{"mkfs.ext4", "debugfs", "e2fsck"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not installed", tool)
		}
	}
	img := filepath.Join(t.TempDir(), "rootfs.ext4")
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-O", "has_journal", img, "64M").CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	if out, err := exec.Command("debugfs", "-w", "-R", "feature needs_recovery", img).CombinedOutput(); err != nil {
		t.Fatalf("debugfs: %v %s", err, out)
	}
	if need, err := ext4NeedsRecovery(img); err != nil || !need {
		t.Fatalf("setup: need=%v err=%v", need, err)
	}
	out, err := exec.Command("e2fsck", "-y", "-E", "journal_only", img).CombinedOutput()
	if ee := (*exec.ExitError)(nil); err != nil && (!errors.As(err, &ee) || ee.ExitCode() > 2) {
		t.Fatalf("e2fsck: %v %s", err, out)
	}
	if need, _ := ext4NeedsRecovery(img); need {
		t.Fatalf("e2fsck -E journal_only left needs_recovery set: %s", out)
	}
}

// The replay sits before both offline writers in prepareBootEnv.
func TestPrepareBootEnvReplaysTheJournalBeforeWriting(t *testing.T) {
	src, err := os.ReadFile("bootenv.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	fn := strings.Index(s, "func prepareBootEnv(")
	body := s[fn:]
	if end := strings.Index(body[1:], "\nfunc "); end > 0 {
		body = body[:end+1]
	}
	replay := strings.Index(body, "replayJournalBeforeOfflineWrite(sandboxID, overlayPath)")
	ca := strings.Index(body, "prepareCAInOverlay(")
	env := strings.Index(body, "writeEnvIntoOverlay(")
	if replay < 0 || ca < 0 || env < 0 || replay > ca || replay > env {
		t.Fatalf("replay at %d must precede the CA write (%d) and the env write (%d)", replay, ca, env)
	}
}
