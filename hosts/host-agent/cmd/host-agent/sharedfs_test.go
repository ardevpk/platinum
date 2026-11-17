package main

import "testing"

func TestSharedfsAttachmentNeedsNoReplica(t *testing.T) {
	a := volShareAtt{AttachmentID: "mnt_01", VolumeID: "vol_01", MountPath: "/mnt/data", Kind: sharedfsKind}
	if err := a.valid(); err != nil {
		t.Fatalf("sharedfs attachment without a replica: %v", err)
	}
	a.Kind = ""
	if a.valid() == nil {
		t.Fatal("a replica attachment without a replica id was accepted")
	}
	a.Kind, a.ReplicaID = "other", "rep_01"
	if a.valid() == nil {
		t.Fatal("an unknown kind was accepted")
	}
}

func TestSharedfsRootIsTheClientMount(t *testing.T) {
	old := dataRoot
	dataRoot = "/var/platinum/data"
	t.Cleanup(func() { dataRoot = old })
	a := volShareAtt{AttachmentID: "mnt_01", VolumeID: "vol_01", MountPath: "/mnt/data", Kind: sharedfsKind}
	if got, want := volShareAttRoot(a), "/var/platinum/data/sharedfs/vol_01/mnt"; got != want {
		t.Fatalf("root %q, want %q", got, want)
	}
	a.Kind = ""
	if got := volShareAttRoot(a); got != volShareRoot("vol_01") {
		t.Fatalf("replica root %q", got)
	}
}

func TestUnescapeMountinfo(t *testing.T) {
	if got := unescapeMountinfo(`/var/a\040b`); got != "/var/a b" {
		t.Fatalf("%q", got)
	}
	if got := unescapeMountinfo("/plain"); got != "/plain" {
		t.Fatalf("%q", got)
	}
}
