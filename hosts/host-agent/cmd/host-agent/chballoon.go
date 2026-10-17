package main

import "os"

// chFreePageReportingArgs adds a size-0 virtio-balloon with free page reporting to a
// freshly booted VM when PT_CH_FREE_PAGE_REPORTING=1 (default off).
//
// Why: a stop snapshot is written sparsely (CH write_region_sparse walks SEEK_DATA /
// SEEK_HOLE on the guest-RAM memfd), but a page the guest touched once stays data in
// the memfd forever after the guest frees it. So a box's image, its stop time and
// its remote-resume fetch track the RAM it EVER touched: a 12 GiB prod box dumped a
// 12,165 MiB image (9-18.6 s stops) that was 2,360 MiB after a cold boot (giga,
// 2026-10-17). With free page reporting the guest kernel (CONFIG_PAGE_REPORTING=y,
// CONFIG_VIRTIO_BALLOON=y in the Ubuntu 6.8 guest kernel) reports free 2 MiB blocks
// and CH punches them out of the memfd (balloon.rs release_memory_range:
// FALLOC_FL_PUNCH_HOLE + MADV_DONTNEED), so they are holes the next snapshot skips.
//
// size=0: the balloon never inflates, so the guest keeps all its RAM. The device is
// part of the VM config, so it travels with snapshots and template clones
// (patchSnapshotConfig keeps unknown keys); a VM booted without it restores without it.
func chFreePageReportingArgs() []string {
	if os.Getenv("PT_CH_FREE_PAGE_REPORTING") != "1" {
		return nil
	}
	return []string{"--balloon", "size=0,free_page_reporting=on"}
}
