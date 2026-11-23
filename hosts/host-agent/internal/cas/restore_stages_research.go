package cas

// Default-off bounded attribution, not an optimization or a replacement for
// materialize/host totals. No paths, digests, identifiers or payloads retained.
import (
	"log"
	"os"
	"time"
)

type restoreStagesResearch struct {
	last time.Time
	us   [8]int64
}

func newRestoreStagesResearch(rootfs bool) *restoreStagesResearch {
	if !rootfs || os.Getenv("PT_RESEARCH_RESTORE_STAGES") != "1" {
		return nil
	}
	return &restoreStagesResearch{last: time.Now()}
}
func (r *restoreStagesResearch) mark(stage int) {
	if r == nil {
		return
	}
	now := time.Now()
	r.us[stage] += now.Sub(r.last).Microseconds()
	r.last = now
}
func (r *restoreStagesResearch) emit() {
	if r == nil {
		return
	}
	log.Printf("[resume-timing-cas-research] fetch_us=%d decode_us=%d setup_us=%d seed_us=%d work_us=%d sync_us=%d publish_us=%d tail_us=%d", r.us[0], r.us[1], r.us[2], r.us[3], r.us[4], r.us[5], r.us[6], r.us[7])
}
