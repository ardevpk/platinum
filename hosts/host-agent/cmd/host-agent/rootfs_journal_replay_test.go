package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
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

func TestReplayRunsOnlyWhenTheJournalNeedsItAndAFailedReplayStopsTheBoot(t *testing.T) {
	prev := replayJournalRun
	t.Cleanup(func() { replayJournalRun = prev })
	calls := 0
	clear := func(path string) error {
		calls++
		b, _ := os.ReadFile(path)
		binary.LittleEndian.PutUint32(b[1024+0x60:], binary.LittleEndian.Uint32(b[1024+0x60:])&^ext4IncompatRecover)
		return os.WriteFile(path, b, 0o644)
	}
	replayJournalRun = clear
	if err := replayJournalBeforeOfflineWrite("sbx_test", writeSuperblock(t, 0xEF53, 0x2c2)); err != nil || calls != 0 {
		t.Fatalf("a clean image: err=%v calls=%d", err, calls)
	}
	dirty := writeSuperblock(t, 0xEF53, 0x2c2|ext4IncompatRecover)
	if err := replayJournalBeforeOfflineWrite("sbx_test", dirty); err != nil || calls != 1 {
		t.Fatalf("a dirty image: err=%v calls=%d", err, calls)
	}
	if need, _ := ext4NeedsRecovery(dirty); need {
		t.Fatal("still needs recovery after the replay")
	}
	// A replay that leaves the flag set (debugfs exits 0 either way) stops the boot.
	replayJournalRun = func(string) error { return nil }
	if err := replayJournalBeforeOfflineWrite("sbx_test", writeSuperblock(t, 0xEF53, 0x2c2|ext4IncompatRecover)); err == nil {
		t.Fatal("a replay that did not clear needs_recovery let the write go ahead")
	}
}

// The bug and the fix on a real image: a journal transaction holding /etc's directory,
// inode-table and bitmap blocks (as a guest killed with / mounted leaves), then the boot
// env written the old way (debugfs first, the replay after, as the kernel's mount did)
// and the new way (journalReplayArgs first).
func TestJournalReplayBeforeTheWriteKeepsTheDisk(t *testing.T) {
	for _, tool := range []string{"mkfs.ext4", "debugfs", "e2fsck", "dumpe2fs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not installed", tool)
		}
	}
	if out, _ := exec.Command("debugfs", "-R", "help", "/dev/null").CombinedOutput(); !strings.Contains(string(out), "journal_run") {
		t.Skip("debugfs has no journal commands")
	}
	dir := t.TempDir()
	run := func(stdin string, name string, args ...string) string {
		t.Helper()
		c := exec.Command(name, args...)
		c.Dir = dir
		if stdin != "" {
			c.Stdin = strings.NewReader(stdin)
		}
		out, _ := c.CombinedOutput()
		return string(out)
	}
	if err := os.WriteFile(filepath.Join(dir, "old.env"), []byte("OLD=1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var big strings.Builder
	for i := 0; i < 160; i++ {
		fmt.Fprintf(&big, "PT_BROWSER_K%d=value-%04d-abcdefghijklmnopqrstuvwxyz\n", i, i)
	}
	if err := os.WriteFile(filepath.Join(dir, "new.env"), []byte(big.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	dirty := func(img string) {
		run("", "mkfs.ext4", "-q", "-F", "-O", "has_journal", img, "64M")
		run("", "debugfs", "-w", "-R", "mkdir /etc", img)
		run("write old.env /etc/pt-env\n", "debugfs", "-w", "-f", "-", img)
		num := func(out, re string) string {
			m := regexp.MustCompile(re).FindStringSubmatch(out)
			if m == nil {
				t.Fatalf("no %q in %q", re, out)
			}
			return m[1]
		}
		blocks := []string{
			num(run("", "debugfs", "-R", "blocks /etc", img), `(\d+)`),
			num(run("", "debugfs", "-R", "imap /etc/pt-env", img), `located at block (\d+)`),
			num(run("", "dumpe2fs", img), `Block bitmap at (\d+)`),
			num(run("", "dumpe2fs", img), `Inode bitmap at (\d+)`),
		}
		raw, err := os.ReadFile(filepath.Join(dir, img))
		if err != nil {
			t.Fatal(err)
		}
		var txn []byte
		for _, b := range blocks {
			n, _ := strconv.Atoi(b)
			txn = append(txn, raw[n*4096:(n+1)*4096]...)
		}
		if err := os.WriteFile(filepath.Join(dir, "txn.bin"), txn, 0o644); err != nil {
			t.Fatal(err)
		}
		run("jo\njw -b "+strings.Join(blocks, ",")+" txn.bin\njc\n", "debugfs", "-w", "-f", "-", img)
		if need, err := ext4NeedsRecovery(filepath.Join(dir, img)); err != nil || !need {
			t.Fatalf("setup: %s needs_recovery=%v err=%v", img, need, err)
		}
	}
	write := "rm /etc/pt-env\nwrite new.env /etc/pt-env\n"
	fsckClean := func(img string) bool { return exec.Command("e2fsck", "-fn", filepath.Join(dir, img)).Run() == nil }
	size := func(img string) int { // stdout only: debugfs puts its version banner on stderr
		out, _ := exec.Command("debugfs", "-R", "cat /etc/pt-env", filepath.Join(dir, img)).Output()
		return len(out)
	}

	dirty("before.img")
	run(write, "debugfs", "-w", "-f", "-", "before.img")
	run("", "debugfs", "-w", "-R", "journal_run", "before.img") // the kernel's replay at mount
	if fsckClean("before.img") && size("before.img") == big.Len() {
		t.Fatal("the old order no longer corrupts: this test no longer shows the bug")
	}

	dirty("after.img")
	args := journalReplayArgs(filepath.Join(dir, "after.img"))
	run("", args[0], args[1:]...)
	if need, _ := ext4NeedsRecovery(filepath.Join(dir, "after.img")); need {
		t.Fatal("journalReplayArgs left needs_recovery set")
	}
	run(write, "debugfs", "-w", "-f", "-", "after.img")
	if !fsckClean("after.img") || size("after.img") != big.Len() {
		t.Fatalf("replayed first: fsck clean=%v, /etc/pt-env %d bytes, want %d", fsckClean("after.img"), size("after.img"), big.Len())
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
