// In-VM agent — runs as PID 1 (or invoked by /sbin/dnah-init) inside the guest.
// Listens on AF_VSOCK port 18047. The host agent reaches us through Cloud
// Hypervisor's vsock unix-socket using the `CONNECT <port>\n` handshake. No
// TCP listener is opened — taking the agent off the bridge network was the
// security win we wanted (anything on the L2 bridge would otherwise have
// been able to ping/exec/read-files via the agent).

package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/creack/pty"
	"github.com/mdlayher/vsock"
)

// Reserved vsock port for the in-VM agent control channel.
// Docs: customer code MUST NOT bind to this AF_VSOCK port (will collide
// with the agent's listener and break /exec /files etc).
const guestPort = 18047

type req struct {
	Op        string   `json:"op"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
	// reconfigure_net params:
	IP        string   `json:"ip,omitempty"`
	Mask      int      `json:"mask,omitempty"`
	Gateway   string   `json:"gateway,omitempty"`
	Iface     string   `json:"iface,omitempty"`
	// file ops
	Path     string `json:"path,omitempty"`
	Size     int64  `json:"size,omitempty"`
	Mode     uint32 `json:"mode,omitempty"`
	Recurse  bool   `json:"recurse,omitempty"`
	// prep_snapshot params (optional secret/state scrub before the snapshot)
	ScrubEnv     []string `json:"scrub_env,omitempty"`     // env keys to unset in /etc/environment
	ClearTmp     bool     `json:"clear_tmp,omitempty"`     // rm -rf /tmp/* /var/tmp/*
	ClearSSHKeys bool     `json:"clear_ssh_keys,omitempty"`// truncate /root/.ssh/authorized_keys
}
type resp struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error,omitempty"`
	TimedOut bool   `json:"timed_out,omitempty"` // exec hit timeout_ms (process group killed)
	// file ops
	Size     int64       `json:"size,omitempty"`
	Mode     uint32      `json:"mode,omitempty"`
	IsDir    bool        `json:"is_dir,omitempty"`
	Mtime    int64       `json:"mtime,omitempty"`
	Entries  []fileEntry `json:"entries,omitempty"`
	// disk_stats — rootfs visibility from inside the VM. Without this, the
	// host has no idea that the guest's / is at 100% and every in-VM service
	// is failing with ENOSPC. Forwarded by host-agent into heartbeat metadata.
	Disk     *diskStats  `json:"disk,omitempty"`
	// free_temp_space — bytes freed by the safe-cleanup sweep.
	FreedBytes int64     `json:"freed_bytes,omitempty"`
}
type fileEntry struct {
	Name  string `json:"name"`
	Size  int64  `json:"size"`
	Mode  uint32 `json:"mode"`
	IsDir bool   `json:"is_dir"`
}

// diskStats is reported by the disk_stats op. Rootfs only — that's the one
// that matters: it's where opencode/kortix-master/sqlite WALs live, and the
// one that wedges with ENOSPC. Add per-mount entries here later if needed.
type diskStats struct {
	TotalBytes int64 `json:"total_bytes"`
	AvailBytes int64 `json:"avail_bytes"`
	UsedPct    int   `json:"used_pct"`
}

func main() {
	if os.Getenv("PATH") == "" {
		os.Setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	}
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	// Load the vsock module chain ourselves before listening. This works for
	// any base image (alpine, ubuntu, webtop, scratch) — no dependency on
	// guest-side `modprobe`/`insmod`, no zstd handling at boot (modules are
	// pre-decompressed to plain .ko by template-from-docker.sh).
	loadKernelModules()
	// Work around CH-v52's post-restore virtio-net missed-RX-interrupt stall
	// (see startNetKeepalive). Launched here so it's running BEFORE we listen:
	// the goroutine is captured in every memory snapshot, so on restore it's
	// already pinging — RX protection is live the instant the VM resumes, with
	// no host-side trigger and no dependency on anything in the user's image.
	go startNetKeepalive()
	// Backstop the virtio-fs mount in case dnah-init didn't run (custom PID 1
	// images that exec straight into uvicorn/etc. and skip our init script).
	// Idempotent — if already mounted by dnah-init, syscall.Mount returns
	// EBUSY which we swallow. Tag matches host-agent's --fs tag=dnah-share.
	_ = os.MkdirAll("/mnt/dnah-share", 0o755)
	if err := syscall.Mount("dnah-share", "/mnt/dnah-share", "virtiofs", 0, ""); err != nil && err != syscall.EBUSY {
		log.Printf("[invm-agent] virtiofs mount (best-effort): %v", err)
	}

	// Vsock listen. Retries cover the boot-time race where the kernel hasn't
	// finished probing virtio-vsock yet (the device shows up a few ms after
	// userspace starts). 50×20 ms = 1 s — well under any reasonable budget.
	var l net.Listener
	for tries := 0; tries < 50; tries++ {
		var err error
		l, err = vsock.Listen(uint32(guestPort), nil)
		if err == nil { break }
		if tries == 49 { log.Fatalf("vsock listen %d: %v", guestPort, err) }
		time.Sleep(20 * time.Millisecond)
	}
	defer l.Close()
	log.Printf("[invm-agent] ready on vsock:%d (cid=any)", guestPort)

	for {
		c, err := l.Accept()
		if err != nil {
			log.Printf("[invm-agent] accept: %v", err)
			continue
		}
		go handle(c)
	}
}

// loadKernelModules insmods the vsock + virtio chain via the init_module(2)
// syscall directly. The path list is the order they need to load in; we look
// under /lib/modules/<uname-r>/kernel/... at the standard locations. Errors
// are ignored — modules may already be loaded or built into the kernel.
func loadKernelModules() {
	var uts syscall.Utsname
	if err := syscall.Uname(&uts); err != nil { return }
	kver := make([]byte, 0, 64)
	for _, c := range uts.Release {
		if c == 0 { break }
		kver = append(kver, byte(c))
	}
	base := "/lib/modules/" + string(kver) + "/kernel"
	candidates := []string{
		base + "/drivers/virtio/virtio.ko",
		base + "/drivers/virtio/virtio_ring.ko",
		base + "/drivers/virtio/virtio_pci.ko",
		base + "/net/vmw_vsock/vsock.ko",
		base + "/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko",
		base + "/net/vmw_vsock/vmw_vsock_virtio_transport.ko",
		base + "/drivers/net/virtio_net.ko",
		base + "/drivers/block/virtio_blk.ko",
		// virtio-fs: fuse first (virtiofs depends on it), then virtiofs itself.
		// Mount is done by dnah-init right after; this is just the module load
		// so an image that skips dnah-init still ends up with the modules
		// in-kernel (the agent runs in either case).
		base + "/fs/fuse/fuse.ko",
		base + "/fs/fuse/virtiofs.ko",
	}
	// Empty params string for init_module's uargs.
	emptyParams := [...]byte{0}
	for _, p := range candidates {
		buf, err := os.ReadFile(p)
		if err != nil { continue }
		// init_module(void *image, unsigned long len, const char *uargs)
		// syscall #175 on amd64.
		const sysInitModule = 175
		_, _, errno := syscall.Syscall(sysInitModule,
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			uintptr(unsafe.Pointer(&emptyParams[0])))
		if errno != 0 && errno != syscall.EEXIST {
			// EEXIST = already loaded — silent. Other errors worth logging
			// (e.g. ENOEXEC means we got a .ko.zst that wasn't pre-decompressed).
			log.Printf("[invm-agent] init_module %s: %v", p, errno)
		}
	}
}

func handle(c net.Conn) {
	defer c.Close()
	for {
		var r req
		if err := readJSON(c, &r, 0); err != nil {
			if err != io.EOF { log.Printf("[invm-agent] read: %v", err) }
			return
		}
		// pty + file modes hijack the connection — after handshake reply, raw bytes flow.
		if r.Op == "pty" {
			handlePTY(c, r)
			return
		}
		if r.Op == "read_file" {
			handleReadFile(c, r)
			return
		}
		if r.Op == "write_file" {
			handleWriteFile(c, r)
			return
		}
		var out resp
		switch r.Op {
		case "ping": out = resp{OK: true}
		case "exec": out = doExec(r.Cmd, r.TimeoutMs)
		case "reconfigure_net": out = doReconfigureNet(r)
		case "stat_file": out = doStatFile(r.Path)
		case "list_dir": out = doListDir(r.Path)
		case "delete_path": out = doDeletePath(r.Path, r.Recurse)
		case "mkdir": out = doMkdir(r.Path, r.Mode)
		case "prep_snapshot": out = doPrepSnapshot(r)
		case "disk_stats": out = doDiskStats()
		case "free_temp_space": out = doFreeTempSpace()
		default:    out = resp{OK: false, Error: "unknown op: " + r.Op}
		}
		if err := writeJSON(c, out); err != nil {
			log.Printf("[invm-agent] write: %v", err)
			return
		}
	}
}

// handlePTY: after sending one ack JSON, the connection becomes a raw bidirectional
// byte stream between the user (caller's WS / TTY) and a bash PTY.
// Caller writes keystrokes; we write PTY output.
func handlePTY(c net.Conn, r req) {
	// Prefer bash if present, fall back to sh.
	shell := "/bin/sh"
	if _, err := os.Stat("/bin/bash"); err == nil { shell = "/bin/bash" }
	cmd := exec.Command(shell, "-l")
	if len(r.Cmd) > 0 { cmd = exec.Command(r.Cmd[0], r.Cmd[1:]...) }
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	ptmx, err := pty.Start(cmd)
	if err != nil { writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	defer func() { _ = ptmx.Close(); _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() }()
	// Initial 80x24 — caller can resend later if desired (out of v1 scope).
	_ = pty.Setsize(ptmx, &pty.Winsize{Rows: 24, Cols: 80})
	_ = writeJSON(c, resp{OK: true})

	// Pipe both directions.
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(ptmx, c); done <- struct{}{} }() // user → pty
	go func() { _, _ = io.Copy(c, ptmx); done <- struct{}{} }() // pty → user
	<-done
}

// doExec runs a command and returns its captured output. It is strictly
// synchronous (request/response): a command that backgrounds a child
// (`server & `) returns as soon as the FOREGROUND command exits — the whole
// process group is then killed, so a backgrounded grandchild does NOT keep the
// call hanging until timeout_ms. (To keep work running past the call, use a
// session/PTY, not run-code/exec.)
//
// Two design points that the old version got wrong:
//  1. We wait on the MAIN PROCESS exiting (cmd.Process.Wait), not on stdout
//     EOF. The old code set cmd.Stdout to a non-*os.File writer, which makes
//     Go's exec spawn an internal copy goroutine that cmd.Wait() blocks on
//     until EVERY descendant closes the inherited pipe — so `foo & ` hung the
//     full timeout even though foo's parent had already exited.
//  2. We run in a fresh process group (Setpgid) and kill the whole group
//     (negative pgid) on both exit and timeout, so no grandchild lingers.
// Either way we ALWAYS return a structured resp — never an empty body.
func doExec(args []string, timeoutMs int) resp {
	if len(args) == 0 { return resp{OK: false, Error: "empty cmd"} }
	if timeoutMs == 0 { timeoutMs = 30000 }
	cmd := exec.Command(args[0], args[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	outR, outW, e1 := os.Pipe()
	errR, errW, e2 := os.Pipe()
	if e1 != nil || e2 != nil {
		if outR != nil { outR.Close(); outW.Close() }
		if errR != nil { errR.Close(); errW.Close() }
		return resp{OK: false, Error: "pipe alloc failed", ExitCode: -1}
	}
	cmd.Stdout, cmd.Stderr = outW, errW

	// Shell convention: 127 = command not found. Without this, "bad-binary"
	// returned {ok:false, exit_code:0} — callers that check exit_code instead
	// of ok would think the command succeeded.
	if err := cmd.Start(); err != nil {
		outR.Close(); outW.Close(); errR.Close(); errW.Close()
		return resp{OK: false, Error: err.Error(), ExitCode: 127}
	}
	// Parent drops its write ends; only the child tree holds them now, so the
	// read ends EOF exactly when the group's last fd-holder is gone.
	outW.Close(); errW.Close()

	var so, se bytes.Buffer
	var cw sync.WaitGroup
	cw.Add(2)
	go func() { defer cw.Done(); _, _ = io.Copy(&so, outR) }()
	go func() { defer cw.Done(); _, _ = io.Copy(&se, errR) }()

	pgid := cmd.Process.Pid // == new pgid (Setpgid with Pgid 0)
	killGroup := func() { _ = syscall.Kill(-pgid, syscall.SIGKILL) }

	done := make(chan *os.ProcessState, 1)
	go func() { st, _ := cmd.Process.Wait(); done <- st }()

	finish := func(st *os.ProcessState, timedOut bool) resp {
		killGroup()  // reap backgrounded grandchildren so they can't linger/leak the pipe
		cw.Wait()    // group dead → read ends EOF → copy goroutines drain + exit
		outR.Close(); errR.Close()
		exit := 0
		if timedOut {
			exit = -1
		} else if st != nil {
			exit = st.ExitCode()
		}
		return resp{OK: !timedOut, TimedOut: timedOut, ExitCode: exit, Stdout: so.String(), Stderr: se.String(),
			Error: func() string { if timedOut { return "timeout" }; return "" }()}
	}

	select {
	case st := <-done:
		return finish(st, false)
	case <-time.After(time.Duration(timeoutMs) * time.Millisecond):
		killGroup()
		<-done // reap the now-killed main process
		return finish(nil, true)
	}
}

// doPrepSnapshot maximises KSM dedup yield on clones by:
//  1. sync(2) — flush dirty page cache to disk so it's not unique-dirty in the snapshot
//  2. drop_caches=3 — release page/dentry/inode caches; recoverable from disk on demand
//  3. madvise(MADV_DONTNEED) on a large zero-buffer — proactively releases physical pages
//
// Net effect after restore: each clone's memory image is mostly zero pages, which KSM
// merges to a single shared page across all clones. Per-clone unique bytes drops
// substantially.
func doPrepSnapshot(r req) resp {
	// 0. Optional secret/state scrub before the memory image is taken. Caller
	//    decides what to wipe — keeping this opt-in keeps the default behaviour
	//    fork-faithful (E2B / Daytona semantic) while making it trivial for a
	//    caller that knows it's about to publish a template to nuke secrets.
	if r.ClearTmp {
		// Strip /tmp and /var/tmp contents but keep the dirs. ENOENT is fine
		// (tmpfs may have been freshly mounted).
		_ = exec.Command("sh", "-c", "rm -rf /tmp/* /tmp/.[!.]* /var/tmp/* /var/tmp/.[!.]* 2>/dev/null").Run()
	}
	if r.ClearSSHKeys {
		_ = os.Truncate("/root/.ssh/authorized_keys", 0)
	}
	if len(r.ScrubEnv) > 0 {
		// Filter /etc/environment in-place: drop any line whose KEY matches.
		raw, err := os.ReadFile("/etc/environment")
		if err == nil {
			lines := strings.Split(string(raw), "\n")
			drop := map[string]bool{}
			for _, k := range r.ScrubEnv { drop[k] = true }
			kept := make([]string, 0, len(lines))
			for _, l := range lines {
				if i := strings.IndexByte(l, '='); i > 0 && drop[l[:i]] { continue }
				kept = append(kept, l)
			}
			_ = os.WriteFile("/etc/environment", []byte(strings.Join(kept, "\n")), 0644)
		}
	}

	// 1. Sync filesystem caches to disk.
	_ = exec.Command("sync").Run()
	// 2. Drop page/dentry/inode caches (root-only proc file).
	_ = os.WriteFile("/proc/sys/vm/drop_caches", []byte("3"), 0644)
	// 3. Allocate a big zero buffer then MADV_DONTNEED it back. Forces the kernel to
	//    keep physical pages backed by the shared zero-page, which KSM trivially dedups.
	const buf = 64 * 1024 * 1024 // 64 MB
	mem, err := syscall.Mmap(-1, 0, buf, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANON)
	if err == nil {
		// Touch every page once to force allocation, then advise we don't need them.
		for i := 0; i < buf; i += 4096 { mem[i] = 0 }
		_ = syscall.Madvise(mem, syscall.MADV_DONTNEED)
		_ = syscall.Munmap(mem)
	}
	return resp{OK: true}
}

// doReconfigureNet swaps the guest's network identity after a snapshot restore.
//
// CRITICAL: we run the ip commands in a goroutine AFTER the handler returns,
// because `ip addr flush` immediately tears down the TCP connection the host
// is reading the response on. So we MUST reply before changing the IP. The
// host serializes restores per snapshot (mutex), then verifies the new IP by
// dialing it — that's the actual confirmation, not the OK we return here.
//
// Inputs are validated before any `ip` command is shelled out: although
// exec.Command bypasses /bin/sh (no shell metachar parsing), `ip` itself
// can be coerced into surprising behaviour by malformed args (e.g.
// `ip route replace default via -h` prints help instead of failing).
// Reject anything that doesn't parse as IPv4 / a sane iface name.
var ifaceRe = regexp.MustCompile(`^[a-zA-Z0-9_.@-]{1,15}$`)

// binPath resolves a command to an absolute path across the usual sbin/bin
// dirs. CRITICAL: dnah-init launches the invm-agent with an EMPTY $PATH, so
// bare exec.Command("ip") fails LookPath even though iproute2 IS installed —
// that silently broke reconfigure_net (the IP never applied → a warm-restored
// clone kept its snapshot-baked IP → unreachable at its routed IP → 502). Never
// rely on inherited PATH here.
func binPath(name string) string {
	for _, d := range []string{"/sbin", "/usr/sbin", "/bin", "/usr/bin", "/usr/local/sbin", "/usr/local/bin"} {
		p := filepath.Join(d, name)
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return p
		}
	}
	return name
}

func doReconfigureNet(r req) resp {
	iface := r.Iface
	if iface == "" { iface = "eth0" }
	if !ifaceRe.MatchString(iface) {
		return resp{OK: false, Error: "invalid iface"}
	}
	mask := r.Mask
	if mask == 0 { mask = 24 }
	if mask < 0 || mask > 32 {
		return resp{OK: false, Error: "invalid mask"}
	}
	if r.IP == "" {
		return resp{OK: false, Error: "ip required"}
	}
	if ip := net.ParseIP(r.IP); ip == nil || ip.To4() == nil {
		return resp{OK: false, Error: "invalid ip"}
	}
	if r.Gateway != "" {
		if gw := net.ParseIP(r.Gateway); gw == nil || gw.To4() == nil {
			return resp{OK: false, Error: "invalid gateway"}
		}
	}

	steps := [][]string{
		{"ip", "addr", "flush", "dev", iface},
		{"ip", "addr", "add", fmt.Sprintf("%s/%d", r.IP, mask), "dev", iface},
		{"ip", "link", "set", iface, "up"},
	}
	if r.Gateway != "" {
		steps = append(steps, []string{"ip", "route", "replace", "default", "via", r.Gateway, "dev", iface})
	}
	go func() {
		// brief delay so the OK response makes it back over the now-doomed connection
		time.Sleep(20 * time.Millisecond)
		for _, s := range steps {
			out, err := exec.Command(binPath(s[0]), s[1:]...).CombinedOutput()
			if err != nil {
				log.Printf("[reconfigure_net] %s failed: %v: %s", strings.Join(s, " "), err, string(out))
			}
		}
		// Provoke a gratuitous ARP so the host bridge learns the new IP→MAC binding immediately.
		_ = exec.Command(binPath("arping"), "-q", "-c", "1", "-A", "-I", iface, r.IP).Run()
	}()
	return resp{OK: true}
}

// startNetKeepalive is the native-Go fix for Cloud Hypervisor v52's
// post-memory-restore virtio-net missed-RX-interrupt stall.
//
// Symptom: after a MEMORY-SNAPSHOT RESTORE, CH-v52's virtio-net device
// intermittently fails to inject the RX interrupt. Inbound data piles up at the
// host TAP while the guest's RX virtqueue sits undrained — every inbound
// transfer (notably the boot-time `git clone` of the session repo) freezes at
// "<1000 bytes/sec / early EOF" until some unrelated RX event forces a NAPI
// poll. Cold-boot VMs never stall (the device inits clean); ~20-30% of restores
// do. Container providers (Daytona) have no virtio-net and never hit it.
//
// Fix: ping the default gateway ~50×/s. It is the inbound ECHO REPLIES (RX)
// that matter — each one is an RX event that makes the device inject the
// interrupt the stalled flow was missing, so RX-NAPI fires and drains ALL
// pending RX (including the stuck transfer). Echo replies are not rate-limited.
//
// Why HERE (invm-agent) and not an injected guest script: this binary is
// stamped into EVERY rootfs by the host-agent at template build, independent of
// the user's Dockerfile — so the workaround is guaranteed present on any image
// (no python/ruby/etc. dependency, which an earlier injected-script version
// silently relied on and lost on minimal images). And because the goroutine is
// captured in the memory snapshot while running, it's already pinging the
// instant a restored VM resumes — exactly when the stall window opens — with no
// host-side trigger. The durable fix is in CH's net-device restore (re-arm RX
// notification); this keeps spawns fast until that ships.
func startNetKeepalive() {
	defer func() { _ = recover() }() // a keepalive bug must never take down PID 1
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_ICMP)
	if err != nil {
		// invm-agent runs as root, so CAP_NET_RAW should be present; if a custom
		// image dropped it, no-op rather than spin.
		log.Printf("[invm-agent] net-keepalive raw socket: %v (skipping)", err)
		return
	}
	defer syscall.Close(fd)
	// Short recv timeout so draining replies never wedges the send loop.
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Sec: 0, Usec: 5000})

	id := uint16(os.Getpid() & 0xffff)
	var seq uint16
	var gw [4]byte
	haveGW := false
	refresh := 0
	buf := make([]byte, 1500)
	for {
		// Re-resolve the gateway ~1×/s. reconfigure_net rewrites the guest IP +
		// default route right after a restore, so a snapshot-baked gateway can be
		// stale; following it keeps the pings landing.
		if refresh <= 0 {
			if g, ok := netGatewayV4(); ok {
				gw, haveGW = g, true
			}
			refresh = 50
		}
		refresh--
		if haveGW {
			seq++
			if err := syscall.Sendto(fd, icmpEcho(id, seq), 0, &syscall.SockaddrInet4{Addr: gw}); err != nil {
				// Network not up yet (e.g. pre-reconfigure) — re-resolve sooner.
				refresh = 0
			}
			// Drain pending replies. The kernel RECEIVING them is the RX event
			// that re-arms the device; the contents are irrelevant.
			for i := 0; i < 4; i++ {
				if _, _, err := syscall.Recvfrom(fd, buf, 0); err != nil {
					break
				}
			}
		}
		time.Sleep(20 * time.Millisecond) // ~50 pkts/s; negligible load
	}
}

// netGatewayV4 returns the IPv4 default-route gateway (network byte order) from
// /proc/net/route. Image-agnostic (no `ip`/`route` binary needed) and cheap
// enough to poll once a second.
func netGatewayV4() ([4]byte, bool) {
	var gw [4]byte
	b, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return gw, false
	}
	for _, ln := range strings.Split(string(b), "\n")[1:] {
		f := strings.Fields(ln)
		if len(f) < 3 || f[1] != "00000000" { // not the default route
			continue
		}
		v, err := strconv.ParseUint(f[2], 16, 32) // gateway, little-endian hex
		if err != nil || v == 0 {
			continue
		}
		gw[0], gw[1], gw[2], gw[3] = byte(v), byte(v>>8), byte(v>>16), byte(v>>24)
		return gw, true
	}
	return gw, false
}

// icmpEcho builds an ICMP echo-request (type 8) with the standard internet checksum.
func icmpEcho(id, seq uint16) []byte {
	p := []byte{8, 0, 0, 0, byte(id >> 8), byte(id), byte(seq >> 8), byte(seq), 'd', 'n', 'a', 'h'}
	var s uint32
	for i := 0; i+1 < len(p); i += 2 {
		s += uint32(p[i])<<8 | uint32(p[i+1])
	}
	for s>>16 != 0 {
		s = (s & 0xffff) + (s >> 16)
	}
	c := ^uint16(s)
	p[2], p[3] = byte(c>>8), byte(c)
	return p
}

func writeJSON(c net.Conn, v any) error {
	b, _ := json.Marshal(v)
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(b)))
	if _, err := c.Write(hdr); err != nil { return err }
	_, err := c.Write(b)
	return err
}

func readJSON(c net.Conn, v any, deadline time.Duration) error {
	if deadline > 0 { c.SetReadDeadline(time.Now().Add(deadline)) } else { c.SetReadDeadline(time.Time{}) }
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(c, hdr); err != nil { return err }
	n := binary.BigEndian.Uint32(hdr)
	if n > 16*1024*1024 { return fmt.Errorf("too large: %d", n) }
	buf := make([]byte, n)
	if _, err := io.ReadFull(c, buf); err != nil { return err }
	return json.Unmarshal(buf, v)
}

// ───────────────────── file ops ─────────────────────
//
// Wire protocol for streaming reads/writes:
//   read_file:  client sends JSON req → server replies JSON {ok,size}; if ok, server
//               then writes `size` raw bytes followed by EOF (closes conn).
//   write_file: client sends JSON req {path,size,mode} → server reads `size` raw bytes
//               from the conn → server replies JSON {ok}.
// stat/list/delete/mkdir are plain JSON request/response (no streaming).

func handleReadFile(c net.Conn, r req) {
	defer c.Close()
	if r.Path == "" { _ = writeJSON(c, resp{OK: false, Error: "path required"}); return }
	f, err := os.Open(r.Path)
	if err != nil { _ = writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	defer f.Close()
	st, err := f.Stat()
	if err != nil { _ = writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	if st.IsDir() { _ = writeJSON(c, resp{OK: false, Error: "is a directory"}); return }
	if err := writeJSON(c, resp{OK: true, Size: st.Size(), Mode: uint32(st.Mode().Perm())}); err != nil { return }
	// Stream raw bytes after the JSON ack.
	_, _ = io.Copy(c, f)
}

func handleWriteFile(c net.Conn, r req) {
	defer c.Close()
	if r.Path == "" { _ = writeJSON(c, resp{OK: false, Error: "path required"}); return }
	if r.Size < 0 { _ = writeJSON(c, resp{OK: false, Error: "negative size"}); return }
	if err := os.MkdirAll(filepathDir(r.Path), 0755); err != nil { _ = writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	mode := os.FileMode(r.Mode)
	if mode == 0 { mode = 0644 }
	f, err := os.OpenFile(r.Path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil { _ = writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	// Read exactly r.Size bytes from the conn into the file.
	if r.Size > 0 {
		if _, err := io.CopyN(f, c, r.Size); err != nil { f.Close(); _ = writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	}
	if err := f.Close(); err != nil { _ = writeJSON(c, resp{OK: false, Error: err.Error()}); return }
	_ = writeJSON(c, resp{OK: true, Size: r.Size, Mode: uint32(mode)})
}

func doStatFile(path string) resp {
	if path == "" { return resp{OK: false, Error: "path required"} }
	st, err := os.Stat(path)
	if err != nil { return resp{OK: false, Error: err.Error()} }
	return resp{OK: true, Size: st.Size(), Mode: uint32(st.Mode().Perm()), IsDir: st.IsDir(), Mtime: st.ModTime().UnixMilli()}
}

func doListDir(path string) resp {
	if path == "" { return resp{OK: false, Error: "path required"} }
	entries, err := os.ReadDir(path)
	if err != nil { return resp{OK: false, Error: err.Error()} }
	out := make([]fileEntry, 0, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil { continue }
		out = append(out, fileEntry{
			Name:  e.Name(),
			Size:  info.Size(),
			Mode:  uint32(info.Mode().Perm()),
			IsDir: info.IsDir(),
		})
	}
	return resp{OK: true, Entries: out}
}

func doDeletePath(path string, recurse bool) resp {
	if path == "" || path == "/" { return resp{OK: false, Error: "refusing"} }
	var err error
	if recurse {
		err = os.RemoveAll(path)
	} else {
		err = os.Remove(path)
	}
	if err != nil { return resp{OK: false, Error: err.Error()} }
	return resp{OK: true}
}

func doMkdir(path string, mode uint32) resp {
	if path == "" { return resp{OK: false, Error: "path required"} }
	m := os.FileMode(mode)
	if m == 0 { m = 0755 }
	if err := os.MkdirAll(path, m); err != nil { return resp{OK: false, Error: err.Error()} }
	return resp{OK: true}
}

// doDiskStats returns the guest rootfs statfs snapshot. Called every few
// seconds by the host-agent from outside the VM and forwarded to the CP so
// the reconciler can emit vm_disk_pressure events well before in-VM services
// start ENOSPC-ing. statfs is a ~µs syscall; safe to poll at ≤5 s intervals.
func doDiskStats() resp {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	// f_blocks/f_bavail are uint32 on some archs and uint64 on others;
	// converting via int64() keeps the JSON shape consistent.
	total := int64(st.Blocks) * int64(st.Bsize)
	avail := int64(st.Bavail) * int64(st.Bsize)
	used := total - avail
	pct := 0
	if total > 0 {
		pct = int((used * 100) / total)
	}
	return resp{OK: true, Disk: &diskStats{TotalBytes: total, AvailBytes: avail, UsedPct: pct}}
}

// doFreeTempSpace runs a conservative, image-agnostic cleanup of paths
// every Linux distro treats as ephemeral by convention: /tmp and /var/tmp.
//
// What we DO NOT do:
//   - touch /workspace (user data — never)
//   - pattern-match on specific runtime detritus (bun PTY .so, opencode
//     WAL, browser caches, etc). Those are application bugs to fix in the
//     image; coding their paths in here is hot-patch slop and only helps
//     one image's flavor of leak. If a template repeatedly fills /tmp
//     within the threshold, the right fix is on the template (mount /tmp
//     as tmpfs in dnah-init — we do that since this commit) or on the
//     leaking app.
//
// What we DO:
//   - regular files (not directories) in /tmp and /var/tmp
//   - that haven't been modified for > 24 h (tunable via env in dnah-init
//     if a template ever wants a different window)
//
// Skipping directories is deliberate: many services keep per-run state
// dirs in /tmp (s6 holders, X11 sockets, dnf locks). Conservative beats
// clever for a self-heal triggered from outside the VM.
func doFreeTempSpace() resp {
	var freed int64
	cutoff := time.Now().Add(-24 * time.Hour)
	for _, dir := range []string{"/tmp", "/var/tmp"} {
		entries, err := os.ReadDir(dir)
		if err != nil { continue }
		for _, e := range entries {
			if e.IsDir() { continue }
			p := dir + "/" + e.Name()
			fi, err := os.Stat(p)
			if err != nil || fi.ModTime().After(cutoff) { continue }
			if err := os.Remove(p); err == nil {
				freed += fi.Size()
			}
		}
	}
	return resp{OK: true, FreedBytes: freed}
}

// filepathDir returns the directory portion of a path without importing path/filepath
// (kept tiny on purpose; in-VM agent is meant to be small).
func filepathDir(p string) string {
	for i := len(p) - 1; i >= 0; i-- {
		if p[i] == '/' {
			if i == 0 { return "/" }
			return p[:i]
		}
	}
	return "."
}
