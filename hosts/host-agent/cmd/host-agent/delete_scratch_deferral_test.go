package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A command can arrive after delete's lifecycle checks but before scratchDelete
// takes scratchMu. Exercise handle, its real disk guard and the Sentry boundary,
// not a handwritten copy of the scratch error string.
func TestDeleteScratchBusyDeferralAndRetry(t *testing.T) {
	for _, mode := range []string{"omitted", "off", "on"} {
		t.Run("flag-"+mode, func(t *testing.T) {
			enabled := mode == "on"
			withScratchRoot(t)
			tr := initWithCapture(t)
			completions := handlerTestCP(t)
			const id = "sbx_SCRATCHDEFER"
			jail := sweepTestJail(t, id)
			if err := os.MkdirAll(scratchDir(), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(scratchPath(id), []byte("synthetic scratch"), 0600); err != nil {
				t.Fatal(err)
			}
			fields := map[string]any{"sandboxId": id}
			if mode != "omitted" {
				fields["deferScratchBusy"] = enabled
			}
			payload, _ := json.Marshal(fields)
			command := hostCommand{ID: "cmd_scratch_defer", SandboxID: new(id), Op: "sandbox.delete", Payload: payload}
			scratchMu.Lock()
			done := make(chan struct{})
			go func() { handle(context.Background(), command); close(done) }()
			// Jail removal precedes scratchDelete. Holding scratchMu puts the
			// other command exactly in the late window that produced KRTX-3945.
			deadline := time.Now().Add(5 * time.Second)
			for {
				_, err := os.Stat(jail)
				if os.IsNotExist(err) {
					break
				}
				if time.Now().After(deadline) {
					scratchMu.Unlock()
					t.Fatal("delete never reached scratch cleanup")
				}
				time.Sleep(time.Millisecond)
			}
			markSandboxBusy(id)
			scratchMu.Unlock()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("delete did not return its deferral")
			}
			clearSandboxBusy(id) // The earlier command finishes; delivery may retry.
			got := completions()
			if len(got) != 1 || got[0]["status"] != "failed" || got[0]["sandboxStateUpdate"] != nil {
				t.Fatalf("deferral must remain a failed, retryable completion: %#v", got)
			}
			msg, _ := got[0]["errorMessage"].(string)
			wantPages := 1
			if enabled {
				wantPages = 0
				if msg != sandboxDeleteDeferral(id) {
					t.Errorf("scratch busy did not use the CP's existing retry classification: %q", msg)
				}
			} else if !strings.Contains(msg, "scratch: a command is working on "+id) {
				t.Errorf("flag off changed the legacy failure: %q", msg)
			}
			if len(tr.events) != wantPages {
				t.Errorf("flag=%v: pages=%d want %d", enabled, len(tr.events), wantPages)
			}
			if b, err := os.ReadFile(scratchPath(id)); err != nil || string(b) != "synthetic scratch" {
				t.Fatalf("active command lost its scratch: %q %v", b, err)
			}
			command.ID = "cmd_scratch_retry"
			handle(context.Background(), command)
			got = completions()
			if len(got) != 2 || got[1]["status"] != "done" {
				t.Fatalf("idle retry did not complete: %#v", got)
			}
			if _, err := os.Stat(scratchPath(id)); !os.IsNotExist(err) {
				t.Fatal("idle retry left its scratch disk behind:", err)
			}
			if entries, _ := os.ReadDir(filepath.Join(dataRoot, scratchTrashDirName)); len(entries) != 1 {
				t.Fatalf("retry did not queue scratch for background removal: %v", entries)
			}
			t.Logf("flag=%v: deferral pages=%d; active disk preserved; idle retry done", enabled, len(tr.events))
		})
	}
}

func TestDeleteScratchFilesystemFailureStillPages(t *testing.T) {
	withScratchRoot(t)
	tr := initWithCapture(t)
	completions := handlerTestCP(t)
	const id = "sbx_SCRATCHFAIL"
	if err := os.MkdirAll(scratchDir(), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(scratchPath(id), []byte("synthetic scratch"), 0600); err != nil {
		t.Fatal(err)
	}
	// A file where the trash directory belongs is a genuine filesystem fault.
	if err := os.WriteFile(filepath.Join(dataRoot, scratchTrashDirName), nil, 0600); err != nil {
		t.Fatal(err)
	}
	handle(context.Background(), hostCommand{ID: "cmd_scratch_fail", SandboxID: new(id), Op: "sandbox.delete",
		Payload: json.RawMessage(`{"sandboxId":"` + id + `","deferScratchBusy":true}`)})
	got := completions()
	if len(got) != 1 || got[0]["status"] != "failed" || len(tr.events) != 1 {
		t.Fatalf("filesystem fault did not fail and page: completions=%#v pages=%d", got, len(tr.events))
	}
	if isDeferredNotFailed("sandbox.delete", got[0]["errorMessage"].(string)) {
		t.Fatal("a real filesystem failure was normalized into an expected deferral")
	}
}
