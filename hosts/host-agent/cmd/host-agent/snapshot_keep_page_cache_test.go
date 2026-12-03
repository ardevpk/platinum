package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// A browser template's builder starts Chromium once so its files are in the guest
// page cache. The default prep drops that cache before the snapshot, so every clone
// read Chromium again from its own disk (prepTemplateGuest). keepPageCache keeps it.

func TestTemplateSnapshotPayloadCarriesKeepPageCache(t *testing.T) {
	// The seed baker's payload for a browser template, and the one every other
	// template (and an older control plane) sends.
	var keep, old templateSnapshotReq
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_a","templateName":"stateful-tpl_a","keepPageCache":true}`), &keep); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_b","templateName":"stateful-tpl_b"}`), &old); err != nil {
		t.Fatal(err)
	}
	if !keep.KeepPageCache || keep.SandboxID != "sbx_a" || keep.TemplateName != "stateful-tpl_a" {
		t.Fatalf("browser payload decoded as %+v", keep)
	}
	if old.KeepPageCache || old.SandboxID != "sbx_b" || old.TemplateName != "stateful-tpl_b" {
		t.Fatalf("payload without the field decoded as %+v; it must keep the old drop", old)
	}
}

func TestPrepTemplateGuestKeepPageCacheSyncsAndNeverDrops(t *testing.T) {
	var ran []string
	drop, sync := templatePrepDropCache, templatePrepSync
	t.Cleanup(func() { templatePrepDropCache, templatePrepSync = drop, sync })
	templatePrepDropCache = func(id string) { ran = append(ran, "drop "+id) }
	templatePrepSync = func(id string) { ran = append(ran, "sync "+id) }

	prepTemplateGuest("sbx_keep", true)
	if got := strings.Join(ran, ","); got != "sync sbx_keep" {
		t.Fatalf("keepPageCache ran %q, want only the sync (prep_snapshot drops the page cache)", got)
	}
	ran = nil
	prepTemplateGuest("sbx_default", false)
	if got := strings.Join(ran, ","); got != "drop sbx_default" {
		t.Fatalf("default ran %q, want prep_snapshot as before", got)
	}
}

func TestSnapshotTemplateTakesItsPrepFromThePayload(t *testing.T) {
	// The seam test above holds only if snapshotTemplate goes through it, and the
	// handler passes the payload's field on.
	body := stripComments(funcBody(t, srcOf(t, "snapshot.go"), "func snapshotTemplate("))
	if !strings.Contains(body, "prepTemplateGuest(sandboxID, keepPageCache)") {
		t.Fatal("snapshotTemplate no longer preps its guest through prepTemplateGuest(sandboxID, keepPageCache)")
	}
	if strings.Contains(body, "prepGuestForSnapshot(") {
		t.Fatal("snapshotTemplate calls prepGuestForSnapshot directly: a browser template's page cache is dropped again")
	}
	if pause, prep := strings.Index(body, `"pause"`), strings.Index(body, "prepTemplateGuest("); pause < 0 || prep > pause {
		t.Fatal("the guest prep must run before the pause")
	}
	handler := srcOf(t, "main.go")
	i := strings.Index(handler, `case "template.snapshot":`)
	if i < 0 {
		t.Fatal(`case "template.snapshot" not found in main.go`)
	}
	c := handler[i:]
	if j := strings.Index(c[1:], "\n\tcase "); j > 0 {
		c = c[:j+1]
	}
	if !strings.Contains(c, "var p templateSnapshotReq") || !strings.Contains(c, "snapshotTemplate(p.SandboxID, p.TemplateName, p.KeepPageCache)") {
		t.Fatal("template.snapshot no longer decodes templateSnapshotReq and passes KeepPageCache to snapshotTemplate")
	}
}
