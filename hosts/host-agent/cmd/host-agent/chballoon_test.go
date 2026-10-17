package main

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestChFreePageReportingArgsOffByDefault(t *testing.T) {
	t.Setenv("PT_CH_FREE_PAGE_REPORTING", "")
	if got := chFreePageReportingArgs(); got != nil {
		t.Fatalf("default must add no device, got %v", got)
	}
	t.Setenv("PT_CH_FREE_PAGE_REPORTING", "true")
	if got := chFreePageReportingArgs(); got != nil {
		t.Fatalf("only the literal 1 enables it, got %v", got)
	}
}

func TestChFreePageReportingArgsOn(t *testing.T) {
	t.Setenv("PT_CH_FREE_PAGE_REPORTING", "1")
	want := []string{"--balloon", "size=0,free_page_reporting=on"}
	if got := chFreePageReportingArgs(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// The balloon frees reported pages with FALLOC_FL_PUNCH_HOLE on the memory's file
// (CH balloon.rs release_memory_range); that only shrinks the snapshot while guest
// RAM is a shared file mapping. Guard the startVM memory line and the wiring.
func TestStartVMWiresFreePageReportingOnSharedMemory(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	if !strings.Contains(s, `"--memory", fmt.Sprintf("size=%dM,thp=on,shared=on", ramMb)`) {
		t.Fatal("startVM guest RAM is no longer shared=on: free page reporting would not punch holes in the snapshot source")
	}
	if !strings.Contains(s, "args = append(args, chFreePageReportingArgs()...)") {
		t.Fatal("startVM no longer appends chFreePageReportingArgs()")
	}
}
