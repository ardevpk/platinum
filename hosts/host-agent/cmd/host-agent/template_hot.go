package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// A TEMPLATE'S WAKE-UP LIST.
//
// CH patch 0008 records the guest pages an on-demand restore faulted on, in
// first-touch order, and the next snapshot of that VM writes them beside
// memory-ranges as memory-hot. Patch 0010 installs the first 16,384 of them
// before the restored guest runs, 0008 replays the rest ahead of the prefault
// sweep. A stopped sandbox's resume gets that list; a template restore never
// does. Its image was taken from a cold-booted builder that was never restored,
// so nothing recorded a list, and no clone of it is ever snapshotted, so nothing
// writes one later. Every browser create therefore faults its wake-up set (the
// restore's own steps, the CDP proxy's node, Chromium; all in guest RAM since
// #3963 keeps the page cache in the image) one 4 KiB page at a time through
// CH's single handler thread.
//
// So the first restore of each template image on a host records the list, and
// every later restore of that image replays it:
//
//   - Record. The restore creates an empty memory-hot.record in the clone's
//     snap dir. CH patch 0012 opens it at the restore and, when the prefault is
//     done (or the session ends), writes the session's faults into it in
//     memory-hot's format. A collector checks that the session reached
//     "prefault done" (a record from a session cut short is partial), that the
//     template is still the same image, and keeps the list in the template
//     dir as memory-hot.<identity>.
//   - Replay. A restore that finds memory-hot.<identity> for the image it
//     restores copies it into the clone's snap dir as memory-hot, where CH
//     looks for it (beside the memory-ranges path it was given, the snap/
//     symlink). 0008 and 0010, already on every host, do the rest. A copy, not
//     a symlink: the jail is handed to the clone's CH identity before every
//     launch, and a per-VM uid is granted only state.json and memory-ranges in
//     a restore source (chRestoreSources).
//
// Bounds. A list holds at most 65,536 pages (CH's HOT_MAX_PAGES; 512 KiB on
// disk), PT_TEMPLATE_HOT_MAX_PAGES lowers it. The record window is the restore
// to its "prefault done": after that every data page is resident and nothing
// faults, so a longer window records nothing more. Only from a warm image
// (templateHotWarmFrac). One recording at a time per image, at most
// templateHotMaxAttempts per image per host (counted on disk, so an agent
// restart does not reset it), and the collector gives up after
// PT_TEMPLATE_HOT_RECORD_WAIT_S. A host whose CH lacks 0012 never asks.
//
// Invalidation. The list is named by the image's identity (templateHotIdentity:
// meta.json, which a bake writes last with its builtAt, and the inode, size and
// mtime of memory-ranges and state.json). A re-bake (#3963) removes the template
// dir first (snapshotTemplate), and a list recorded from the old image that
// lands after it is named by the old identity, so no restore ever replays it.
//
// PT_TEMPLATE_HOT=0 turns both halves off.

const (
	// templateHotPrefix names a template's list: memory-hot.<identity>.
	templateHotPrefix = "memory-hot."
	// templateHotRecordFile is CH patch 0012's HOT_RECORD_FILENAME. The same
	// bytes are the marker chHasTemplateHotRecord looks for in the binary.
	templateHotRecordFile = "memory-hot.record"
	// templateHotReplayFile is CH patch 0008's HOT_FILENAME.
	templateHotReplayFile = "memory-hot"
	// templateHotMaxAttempts recordings per image per host. A recording
	// fails only when its clone dies before its prefault is done, or the host's
	// CH writes nothing; trying forever would ask every restore.
	templateHotMaxAttempts = 2
	// templateHotMagic is memory-hot's 8-byte magic (patch 0008 HOT_MAGIC).
	templateHotMagic = "PTHOT001"
)

func templateHotEnabled() bool { return strings.TrimSpace(os.Getenv("PT_TEMPLATE_HOT")) != "0" }

// templateHotMaxPages is the most pages a template list keeps:
// PT_TEMPLATE_HOT_MAX_PAGES, default and ceiling CH's own cap (hotWarmMaxPages).
// A recording longer than this keeps its first touches.
func templateHotMaxPages() int {
	n := hotWarmMaxPages
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_TEMPLATE_HOT_MAX_PAGES"))); err == nil && v > 0 && v < n {
		n = v
	}
	return n
}

// templateHotRecordWait bounds how long a recording waits for its clone's CH to
// fill the record: PT_TEMPLATE_HOT_RECORD_WAIT_S, default 120 (a 12 GiB image's
// prefault takes up to ~15 s; a browser's ~1-3 s).
func templateHotRecordWait() time.Duration {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_TEMPLATE_HOT_RECORD_WAIT_S"))); err == nil && v > 0 && v <= 3600 {
		return time.Duration(v) * time.Second
	}
	return 120 * time.Second
}

// templateHotWarmFrac: an image less resident than this is not recorded from.
// A recording made while the image is cold is short and it is kept for good:
// the guest waits on the disk, the prefault sweep overtakes it, and few of its
// pages fault. uffd_restore_bench (infra/ch/bench): a 20,000-page wake set
// recorded 4,528 pages from a cold image against 18,276 warm, and the replay of
// the short list took 187 ms against 73 ms for the warm one (225 ms without).
// The bake warms the image (warmOneSnapshot) and so does a restore of a cold
// one (#3946), so a later restore records instead.
const templateHotWarmFrac = 0.8

// Seams for tests.
var (
	templateHotPoll           = 250 * time.Millisecond
	templateHotStartCollector = func(r *templateHotRecording) { go r.collect() }
	chHasTemplateHotRecord    = func() bool { return chBinaryHas(chBinary, templateHotRecordFile) }
	templateHotResidency      = templateImageResident
)

// isTemplateSnapDir: snapDir is a template capture (snapshot-templates/<name>),
// not a stopped sandbox's image (memclone.go), which has its own list.
func isTemplateSnapDir(snapDir string) bool {
	return filepath.Dir(filepath.Clean(snapDir)) == filepath.Join(dataRoot, "snapshot-templates")
}

// templateHotIdentity names one template image: a re-bake, a re-capture or a
// rewrite of either file gives another name.
func templateHotIdentity(snapDir string) (string, error) {
	meta, err := os.ReadFile(filepath.Join(snapDir, "meta.json"))
	if err != nil {
		return "", err
	}
	h := sha256.New()
	h.Write([]byte("pt-template-hot-v1\n"))
	h.Write(meta)
	for _, f := range []string{"memory-ranges", "state.json"} {
		fi, err := os.Stat(filepath.Join(snapDir, f))
		if err != nil {
			return "", err
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			return "", fmt.Errorf("stat %s: no inode", f)
		}
		fmt.Fprintf(h, "\n%s %d %d %d", f, st.Ino, fi.Size(), fi.ModTime().UnixNano())
	}
	return hex.EncodeToString(h.Sum(nil))[:16], nil
}

func templateHotListPath(snapDir, id string) string {
	return filepath.Join(snapDir, templateHotPrefix+id)
}

func templateHotAttemptsPath(snapDir, id string) string {
	return filepath.Join(snapDir, templateHotPrefix+id+".attempts")
}

var errHotIncomplete = errors.New("memory-hot: shorter than its count")

// parseHotPages reads memory-hot's format ("PTHOT001", u64 LE count, count u64
// LE guest-physical page addresses). errHotIncomplete: the header is there and
// the addresses are not all written yet.
func parseHotPages(data []byte) ([]uint64, error) {
	if len(data) < 16 {
		return nil, errHotIncomplete
	}
	if string(data[:8]) != templateHotMagic {
		return nil, errors.New("memory-hot: bad magic")
	}
	count := binary.LittleEndian.Uint64(data[8:16])
	if count == 0 || count > hotWarmMaxPages {
		return nil, fmt.Errorf("memory-hot: %d pages (want 1..%d)", count, hotWarmMaxPages)
	}
	want := 16 + 8*count
	if uint64(len(data)) < want {
		return nil, errHotIncomplete
	}
	if uint64(len(data)) > want {
		return nil, errors.New("memory-hot: longer than its count")
	}
	pages := make([]uint64, count)
	for i := range pages {
		g := binary.LittleEndian.Uint64(data[16+8*i:])
		if g%4096 != 0 {
			return nil, fmt.Errorf("memory-hot: address %#x is not page aligned", g)
		}
		pages[i] = g
	}
	return pages, nil
}

func encodeHotPages(pages []uint64) []byte {
	b := make([]byte, 16+8*len(pages))
	copy(b, templateHotMagic)
	binary.LittleEndian.PutUint64(b[8:], uint64(len(pages)))
	for i, g := range pages {
		binary.LittleEndian.PutUint64(b[16+8*i:], g)
	}
	return b
}

// templateHotStep is what a template restore did about its wake-up list.
type templateHotStep struct {
	Mode  string // "replay", "record", or "" (neither; Why says why)
	Pages int    // replay: pages handed to CH
	Why   string
}

func (s templateHotStep) String() string {
	switch s.Mode {
	case "replay":
		return fmt.Sprintf("replay pages=%d", s.Pages)
	case "record":
		return "record"
	}
	return "none(" + s.Why + ")"
}

// templateHotInFlight holds the images being recorded on this host, by list path.
var templateHotInFlight = struct {
	sync.Mutex
	m map[string]bool
}{m: map[string]bool{}}

// templateHotPrepare runs before a restore's CH spawn, with the clone's snap dir
// built. It hands CH the image's list when there is one, or asks CH to record
// it. It never fails the restore: every error is a restore without a list.
func templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir string) templateHotStep {
	if !isTemplateSnapDir(snapDir) {
		return templateHotStep{Why: "not a template"}
	}
	step := templateHotPrepareTemplate(sandboxID, snapDir, cloneSnapDir, jailDir)
	log.Printf("[perf] %s template-hot %s %s", sandboxID, filepath.Base(snapDir), step)
	return step
}

func templateHotPrepareTemplate(sandboxID, snapDir, cloneSnapDir, jailDir string) templateHotStep {
	if !templateHotEnabled() {
		return templateHotStep{Why: "off"}
	}
	id, err := templateHotIdentity(snapDir)
	if err != nil {
		return templateHotStep{Why: "no identity"}
	}
	listPath := templateHotListPath(snapDir, id)
	if data, err := os.ReadFile(listPath); err == nil {
		pages, perr := parseHotPages(data)
		if perr == nil {
			if werr := os.WriteFile(filepath.Join(cloneSnapDir, templateHotReplayFile), data, 0o644); werr != nil {
				return templateHotStep{Why: "copy failed"}
			}
			return templateHotStep{Mode: "replay", Pages: len(pages)}
		}
		// Only this agent writes it, by rename: a bad one is a torn write from
		// a crash. Drop it and record again.
		log.Printf("[template-hot] %s: dropping unreadable list %s: %v", filepath.Base(snapDir), filepath.Base(listPath), perr)
		_ = os.Remove(listPath)
	}
	if !chHasTemplateHotRecord() {
		return templateHotStep{Why: "ch cannot record"}
	}
	// Before the slot and the attempt: a cold image is skipped, not failed.
	if r := templateHotResidency(snapDir); r >= 0 && r < templateHotWarmFrac {
		return templateHotStep{Why: "image cold"}
	}
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	if templateHotInFlight.m[listPath] {
		return templateHotStep{Why: "recording"}
	}
	attempts := readAttempts(templateHotAttemptsPath(snapDir, id))
	if attempts >= templateHotMaxAttempts {
		return templateHotStep{Why: "attempts spent"}
	}
	if err := os.WriteFile(templateHotAttemptsPath(snapDir, id), []byte(strconv.Itoa(attempts+1)), 0o644); err != nil {
		return templateHotStep{Why: "attempts not writable"}
	}
	recordPath := filepath.Join(cloneSnapDir, templateHotRecordFile)
	if err := os.WriteFile(recordPath, nil, 0o644); err != nil {
		return templateHotStep{Why: "record not writable"}
	}
	templateHotInFlight.m[listPath] = true
	templateHotStartCollector(&templateHotRecording{
		sandboxID: sandboxID, snapDir: snapDir, id: id,
		recordPath: recordPath, jailDir: jailDir,
		deadline: time.Now().Add(templateHotRecordWait()),
	})
	return templateHotStep{Mode: "record"}
}

func readAttempts(path string) int {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || n < 0 {
		return templateHotMaxAttempts // unreadable: never ask again for this image
	}
	return n
}

// templateHotRecording is one clone's recording of its template's list.
type templateHotRecording struct {
	sandboxID, snapDir, id string
	recordPath, jailDir    string
	deadline               time.Time
}

// collect waits for the clone's CH to fill the record and keeps it as the
// image's list. It gives up when the clone's jail goes (a failed or deleted
// clone), when the record is malformed, or at the deadline; the attempt stays
// counted.
func (r *templateHotRecording) collect() {
	listPath := templateHotListPath(r.snapDir, r.id)
	defer func() {
		templateHotInFlight.Lock()
		delete(templateHotInFlight.m, listPath)
		templateHotInFlight.Unlock()
	}()
	tpl := filepath.Base(r.snapDir)
	for {
		pages, why, done := r.poll()
		if done {
			if why != "" {
				log.Printf("[template-hot] %s: no list from %s: %s", tpl, r.sandboxID, why)
				return
			}
			if err := r.keep(pages); err != nil {
				log.Printf("[template-hot] %s: list from %s not kept: %v", tpl, r.sandboxID, err)
				return
			}
			log.Printf("[template-hot] %s: kept %d wake-up pages recorded by %s as %s; later restores replay them",
				tpl, len(pages), r.sandboxID, filepath.Base(listPath))
			return
		}
		if time.Now().After(r.deadline) {
			log.Printf("[template-hot] %s: no list from %s: nothing recorded within %s", tpl, r.sandboxID, templateHotRecordWait())
			return
		}
		time.Sleep(templateHotPoll)
	}
}

// poll looks at the record once. done with why=="" and pages: a complete list
// from a session that reached its prefault. done with why: give up.
func (r *templateHotRecording) poll() (pages []uint64, why string, done bool) {
	data, err := os.ReadFile(r.recordPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil, "the clone's jail is gone", true
	}
	if err != nil || len(data) == 0 {
		return nil, "", false
	}
	pages, err = parseHotPages(data)
	if errors.Is(err, errHotIncomplete) {
		return nil, "", false
	}
	if err != nil {
		return nil, err.Error(), true
	}
	// CH 0012 also fills the record when a session ends before its prefault
	// (the VM stopped or died): that list is cut short. It writes the record
	// just before the "prefault done" line, so a complete session shows the
	// line a moment later; until then keep looking.
	if !chLogHasPrefaultDone(r.jailDir) {
		return nil, "", false
	}
	return pages, "", true
}

// keep stores pages as the list of the image they were recorded from, unless
// the template dir holds another image by now.
func (r *templateHotRecording) keep(pages []uint64) error {
	now, err := templateHotIdentity(r.snapDir)
	if err != nil {
		return fmt.Errorf("template gone: %w", err)
	}
	if now != r.id {
		return fmt.Errorf("template re-baked while recording (%s, now %s)", r.id, now)
	}
	if max := templateHotMaxPages(); len(pages) > max {
		pages = pages[:max]
	}
	listPath := templateHotListPath(r.snapDir, r.id)
	tmp := listPath + ".tmp"
	if err := os.WriteFile(tmp, encodeHotPages(pages), 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, listPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Remove(r.recordPath)
	removeStaleTemplateHot(r.snapDir, r.id)
	return nil
}

// removeStaleTemplateHot removes every list, attempt count and leftover temp
// file in snapDir that belongs to another image than id.
func removeStaleTemplateHot(snapDir, id string) {
	matches, _ := filepath.Glob(filepath.Join(snapDir, templateHotPrefix+"*"))
	for _, m := range matches {
		rest := strings.TrimPrefix(filepath.Base(m), templateHotPrefix)
		if rest == "record" || strings.HasPrefix(rest, id) {
			continue
		}
		_ = os.Remove(m)
	}
}

// chBinaryHas reports whether the binary at path contains marker. The answer is
// kept per (inode, size, mtime), so a binary swapped under a running agent
// (deploy-hosts ch_only) is read again.
func chBinaryHas(path, marker string) bool {
	fi, err := os.Stat(path)
	if err != nil {
		return false
	}
	var ino uint64
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		ino = st.Ino
	}
	key := fmt.Sprintf("%s\x00%s\x00%d\x00%d\x00%d", path, marker, ino, fi.Size(), fi.ModTime().UnixNano())
	chBinaryMarkers.Lock()
	defer chBinaryMarkers.Unlock()
	if v, ok := chBinaryMarkers.m[key]; ok {
		return v
	}
	data, err := os.ReadFile(path)
	has := err == nil && bytes.Contains(data, []byte(marker))
	if err == nil {
		if len(chBinaryMarkers.m) > 64 {
			chBinaryMarkers.m = map[string]bool{}
		}
		chBinaryMarkers.m[key] = has
		log.Printf("[host-agent] CH capability probe: %q=%v (%s)", marker, has, path)
	}
	return has
}

var chBinaryMarkers = struct {
	sync.Mutex
	m map[string]bool
}{m: map[string]bool{}}
