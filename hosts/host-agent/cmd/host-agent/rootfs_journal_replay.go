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
// kernel would have: e2fsck -E journal_only, only when the flag is set.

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

// replayJournalRun replays one image's journal (a var so tests stand in for e2fsck).
var replayJournalRun = func(path string) (fsckOutcome, error) {
	return fsckExt4CommandWithin(path, time.Minute, "e2fsck", "-y", "-E", "journal_only", path)
}

// replayJournalBeforeOfflineWrite replays the journal of an image about to be
// written offline, when it has one to replay. It never fails the boot: a
// replay that did not clear the flag is logged and reported, and the boot goes
// on as it did before this existed.
func replayJournalBeforeOfflineWrite(sandboxID, path string) {
	need, err := ext4NeedsRecovery(path)
	if err != nil || !need {
		return
	}
	t0 := time.Now()
	outcome, rerr := replayJournalRun(path)
	still, _ := ext4NeedsRecovery(path)
	if rerr != nil || still {
		err := fmt.Errorf("journal replay before the offline env write left %s needing recovery: %v %s", path, rerr, outcome.Output)
		log.Printf("[host-agent] %s: %v", sandboxID, err)
		captureErr(err, "rootfs-journal-replay", map[string]string{"sandboxId": sandboxID})
		return
	}
	log.Printf("[host-agent] %s: replayed the rootfs journal before writing its env (%dms)", sandboxID, time.Since(t0).Milliseconds())
}
