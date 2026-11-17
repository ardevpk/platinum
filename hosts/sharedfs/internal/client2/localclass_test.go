package client2

import (
	"os"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The local class never hides content the volume has: dist/ (tracked by
// many repos) is shared by default, a local-class name another mount
// published is shared, and only a local-class name the volume lacks, or
// one this mount already made locally, is local.
func TestLocalClassNeverHidesShared(t *testing.T) {
	a, b, _ := realPair(t, nil)
	root := uint64(wire2.RootIno)
	for _, n := range []string{"dist", "target", "app.db", "x.sqlite"} {
		if a.isLocalIn(root, n) {
			t.Fatalf("%s is local class by default", n)
		}
	}
	if !a.isLocalIn(root, "node_modules") {
		t.Fatal("node_modules absent from the volume must be local")
	}
	// A made its own node_modules locally: it stays local on A
	a.mkLocalParent(root)
	if err := os.Mkdir(a.localPath(root, "node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}
	// .cache published to the volume (created through the shared path, as a
	// mount with other globs or a fork's tree would have it)
	sharedMkdir(t, b, root, ".cache")
	sharedMkdir(t, b, root, "node_modules")
	if a.isLocalIn(root, ".cache") {
		t.Fatal("A hides the shared .cache behind the local class")
	}
	if !a.isLocalIn(root, "node_modules") {
		t.Fatal("A's own local node_modules must stay local")
	}
	if b.isLocalIn(root, "node_modules") {
		t.Fatal("B hides the shared node_modules")
	}
	if b.isLocalIn(root, ".cache") {
		t.Fatal("B hides the shared .cache")
	}
	if !b.isLocalIn(root, ".turbo") {
		t.Fatal(".turbo absent from the volume must be local")
	}
}
