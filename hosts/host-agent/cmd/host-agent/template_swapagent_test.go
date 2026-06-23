package main

import (
	"strings"
	"testing"
)

func TestDebugfsReplaceScript(t *testing.T) {
	got := debugfsReplaceScript("/usr/local/bin/kortix-agent", "/tmp/aec-swap-x/kortix-agent", 0o100755)
	want := "rm /usr/local/bin/kortix-agent\n" +
		"write /tmp/aec-swap-x/kortix-agent /usr/local/bin/kortix-agent\n" +
		"sif /usr/local/bin/kortix-agent mode 0100755\n"
	if got != want {
		t.Fatalf("debugfsReplaceScript:\n got: %q\nwant: %q", got, want)
	}
	// The exec bit (0100755 = regular-file type + rwxr-xr-x) MUST survive the
	// swap, else the entrypoint can't exec the replaced agent. debugfs `write`
	// alone lands a 0644 file — the `sif mode` line is what restores +x.
	if !strings.Contains(got, "mode 0100755") {
		t.Errorf("missing exec mode 0100755 — swapped agent would not be executable: %q", got)
	}
	// Order matters: rm before write before sif.
	if i, j, k := strings.Index(got, "rm "), strings.Index(got, "write "), strings.Index(got, "sif "); !(i < j && j < k) {
		t.Errorf("debugfs ops out of order (want rm < write < sif): %q", got)
	}
}
