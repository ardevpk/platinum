//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The residency the recording gate reads: a just-written image is in the page
// cache, a missing one cannot be measured.
func TestTemplateImageResidentReadsThePageCache(t *testing.T) {
	dir := t.TempDir()
	data := make([]byte, 1<<20)
	for i := range data {
		data[i] = byte(i)
	}
	if err := os.WriteFile(filepath.Join(dir, "memory-ranges"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	if r := templateImageResident(dir); r < templateHotWarmFrac {
		t.Fatalf("a just-written image reads %.2f resident, want at least %.1f", r, templateHotWarmFrac)
	}
	if r := templateImageResident(filepath.Join(dir, "missing")); r != -1 {
		t.Fatalf("a missing image reads %.2f, want -1", r)
	}
}
