package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"log"
	"os"
	"time"
)

// A rootfs whose guest was killed while it had the filesystem mounted keeps
// transactions in its ext4 journal that are not yet in their home blocks: the
// superblock says so with INCOMPAT_RECOVER (needs_recovery). Every disk-only
// stop is such a kill (stopDiskOnly: sync, then the VM is torn down), and so is
// a host crash under a running guest.
//
// The next cold boot writes /etc/pt-env and the egress CA into a clone of that
// disk OFFLINE with debugfs (prepareBootEnv), and debugfs writes the home
// blocks without replaying the journal. The guest kernel then replays the
// journal at mount, over what debugfs wrote: inode table, bitmap and directory
// blocks go back to their pre-stop copies under a file debugfs just made. On
// Dev 2026-12-03 that killed every restored browser on its SECOND resume
// (create, pause, resume, pause, resume: "guest not ready post-resume
// (disk-only boot)", 3 of 3; the first resume's journal held only what the
// warm fork wrote). The same browser with its journal flushed before the
// second pause (fsfreeze) resumed in 4.1 s.
//
// So before any offline write the journal is replayed offline, the way the
// kernel would have, only when the flag is set: debugfs journal_run, which
// replays and clears needs_recovery and checks nothing else (e2fsck -E
// journal_only goes on into a full -y repair whenever its superblock check
// fixes something: review of #3947). Reproduced offline in
// TestJournalReplayBeforeTheWriteKeepsTheDisk: written first, the new file reads
// 0 bytes and e2fsck exits 4; replayed first, it is whole and the check clean.

// ext4NeedsRecovery reads an ext4 image's superblock: whether its journal still
// has to be replayed (INCOMPAT_RECOVER).
func ext4NeedsRecovery(path string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	var sb [0x64]byte // the superblock, at 1024, up to s_feature_incompat (0x60)
	if _, err := f.ReadAt(sb[:], 1024); err != nil {
		return false, err
	}
	if binary.LittleEndian.Uint16(sb[0x38:]) != 0xEF53 {
		return false, errNotExt4
	}
	return binary.LittleEndian.Uint32(sb[0x60:])&ext4IncompatRecover != 0, nil
}

const ext4IncompatRecover = 0x0004

var errNotExt4 = errors.New("not an ext4 image")

// journalReplayArgs is the replay command for one image (the tests run the same).
func journalReplayArgs(path string) []string {
	return []string{"debugfs", "-w", "-R", "journal_run", path}
}

// replayJournalRun replays one image's journal (a var so tests stand in for debugfs).
// debugfs exits 0 whether or not a command worked: the caller reads the flag back.
var replayJournalRun = func(path string) error {
	t := guestFS(path, journalReplayArgs(path)...)
	t.Timeout = time.Minute
	if out, err := t.combinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, truncateBytes(out, 300))
	}
	return nil
}

// replayJournalBeforeOfflineWrite replays the journal of an image about to be
// written offline, when it has one to replay. A replay that did not clear the
// flag fails the boot: writing anyway is what corrupts the disk, and a failed
// disk-only resume puts the kept disk back for a retry (pause.go).
func replayJournalBeforeOfflineWrite(sandboxID, path string) error {
	need, err := ext4NeedsRecovery(path)
	if err != nil || !need {
		return nil
	}
	t0 := time.Now()
	rerr := replayJournalRun(path)
	if still, serr := ext4NeedsRecovery(path); rerr != nil || serr != nil || still {
		err := fmt.Errorf("the rootfs journal could not be replayed before the boot env write (%v %v); not booting a disk the write would corrupt", rerr, serr)
		log.Printf("[host-agent] %s: %v", sandboxID, err)
		captureErr(err, "rootfs-journal-replay", map[string]string{"sandboxId": sandboxID})
		return err
	}
	log.Printf("[host-agent] %s: replayed the rootfs journal before writing its env (%dms)", sandboxID, time.Since(t0).Milliseconds())
	return nil
}
