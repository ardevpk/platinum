// DaytoNah host agent.
// Registers with control plane, polls for commands, manages local Cloud Hypervisor VMs.
//
// Architecture (BUILD.md §2.5, §10):
//   control plane → DB host_commands queue → this agent polls → CH HTTP API → microVM
//                                                            → vsock → in-VM agent
//
// Single binary, dev-mode runs control plane on same host so polls localhost.

package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// vsock package no longer needed on host side — we use unix socket bridge
var _ = strings.HasPrefix

const (
	agentVersion = "0.1.0"
	dataRoot     = "/var/dnah/data"
	chBinary     = "/usr/local/bin/cloud-hypervisor"
)

var (
	cpURL      = envOr("CONTROL_PLANE_URL", "http://127.0.0.1:3000")
	adminToken = envOr("ADMIN_TOKEN", "dev_admin_token_change_me")
	hostID     = envOr("HOST_ID", "")
	region     = envOr("REGION", "fr-par")
	zone       = envOr("ZONE", "fr-par-2")
	publicIP   = envOr("PUBLIC_IP", "")
)

// In-memory registry of running VM processes (by sandbox id).
type vmEntry struct {
	cmd      *exec.Cmd
	jailDir  string
	apiSock  string
	vsockCid uint32
	tapName  string
	ip       string  // 10.42.0.X
	mac      string
}
var (
	vmsMu sync.Mutex
	vms   = map[string]*vmEntry{}

	// Per-host IP allocator: 10.42.0.10 .. 10.42.0.250
	ipMu      sync.Mutex
	nextIPOct = 10
	usedIPs   = map[int]bool{}
)

const (
	bridgeName = "dnah-br0"
	hostGwIP   = "10.42.0.1"
	netmask    = "255.255.255.0"
)

func allocIP() (int, string, string, error) {
	ipMu.Lock()
	defer ipMu.Unlock()
	for tries := 0; tries < 250; tries++ {
		o := nextIPOct
		nextIPOct++
		if nextIPOct > 250 { nextIPOct = 10 }
		if usedIPs[o] { continue }
		usedIPs[o] = true
		ip := fmt.Sprintf("10.42.0.%d", o)
		// MAC: 02:dn:00:00:00:XX  (locally administered)
		mac := fmt.Sprintf("02:dn:42:00:00:%02x", o)
		// Note: 'dn' is invalid hex — fix
		mac = fmt.Sprintf("02:42:00:00:00:%02x", o)
		return o, ip, mac, nil
	}
	return 0, "", "", fmt.Errorf("no free IPs in pool")
}

func releaseIP(o int) {
	ipMu.Lock(); delete(usedIPs, o); ipMu.Unlock()
}

func setupTAP(tapName, mac string) error {
	// ip tuntap add dev tapNN mode tap; ip link set tapNN master dnah-br0; ip link set tapNN up
	cmds := [][]string{
		{"ip", "tuntap", "add", "dev", tapName, "mode", "tap"},
		{"ip", "link", "set", "dev", tapName, "master", bridgeName},
		{"ip", "link", "set", "dev", tapName, "up"},
	}
	for _, c := range cmds {
		if out, err := exec.Command(c[0], c[1:]...).CombinedOutput(); err != nil {
			return fmt.Errorf("%v: %w: %s", c, err, out)
		}
	}
	return nil
}

func teardownTAP(tapName string) {
	exec.Command("ip", "link", "del", "dev", tapName).Run()
}

func main() {
	if publicIP == "" {
		publicIP = detectPublicIP()
	}
	log.Printf("[host-agent] v%s host_id=%s region=%s/%s public_ip=%s", agentVersion, hostID, region, zone, publicIP)

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	// 1. Register
	id, err := register()
	if err != nil { log.Fatalf("register: %v", err) }
	hostID = id
	log.Printf("[host-agent] registered as %s", hostID)

	// 2. Heartbeat loop
	go heartbeatLoop(ctx)

	// 3. Command poll loop
	pollLoop(ctx)
}

// ───────────────────────── Control plane RPC ─────────────────────────

func register() (string, error) {
	cpu, ram, disk := hostCapacity()
	body := map[string]any{
		"id":           hostID,
		"region":       region,
		"zone":         zone,
		"publicIp":     publicIP,
		"cpuTotal":     cpu,
		"ramTotalMb":   ram,
		"diskTotalGb":  disk,
		"agentVersion": agentVersion,
	}
	if hostID == "" { delete(body, "id") }
	var resp struct{ ID string `json:"id"` }
	if err := postJSON("/internal/hosts/register", body, &resp); err != nil { return "", err }
	return resp.ID, nil
}

func heartbeatLoop(ctx context.Context) {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done(): return
		case <-t.C:
			body := map[string]any{}
			_ = postJSON(fmt.Sprintf("/internal/hosts/%s/heartbeat", hostID), body, nil)
		}
	}
}

func pollLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done(): return
		default:
		}
		var cmds []hostCommand
		if err := postJSON(fmt.Sprintf("/internal/hosts/%s/commands/poll?max=4", hostID), nil, &cmds); err != nil {
			log.Printf("[host-agent] poll error: %v", err)
			time.Sleep(2 * time.Second)
			continue
		}
		if len(cmds) == 0 {
			time.Sleep(500 * time.Millisecond)
			continue
		}
		for _, c := range cmds {
			go handle(ctx, c)
		}
	}
}

type hostCommand struct {
	ID         string          `json:"id"`
	HostID     string          `json:"host_id"`
	SandboxID  *string         `json:"sandbox_id"`
	Op         string          `json:"op"`
	Payload    json.RawMessage `json:"payload"`
}

func handle(ctx context.Context, c hostCommand) {
	log.Printf("[host-agent] cmd %s op=%s sbx=%v", c.ID, c.Op, c.SandboxID)
	var (
		result      any
		errMsg      string
		stateUpdate map[string]any
	)
	switch c.Op {
	case "sandbox.create":
		var p struct {
			SandboxID  string `json:"sandboxId"`
			CPU        int    `json:"cpu"`
			RamMb      int    `json:"ramMb"`
			DiskGb     int    `json:"diskGb"`
			VsockCid   uint32 `json:"vsockCid"`
			KernelPath string `json:"kernelPath"`
			RootfsPath string `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		ip, err := startVM(p.SandboxID, p.CPU, p.RamMb, p.KernelPath, p.RootfsPath, p.VsockCid)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			ready := waitForGuestReady(p.SandboxID, 15*time.Second)
			if ready {
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			} else {
				errMsg = "in-VM agent didn't respond within 15s"
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg, "internalIp": ip}
			}
		}

	case "sandbox.exec":
		var p struct {
			SandboxID string   `json:"sandboxId"`
			VsockCid  uint32   `json:"vsockCid"`
			Cmd       []string `json:"cmd"`
			TimeoutMs int      `json:"timeoutMs"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.TimeoutMs == 0 { p.TimeoutMs = 30000 }
		res, err := guestExec(p.SandboxID, p.Cmd, time.Duration(p.TimeoutMs)*time.Millisecond)
		if err != nil { errMsg = err.Error() } else { result = res }

	case "sandbox.delete":
		var p struct {
			SandboxID string `json:"sandboxId"`
			VsockCid  uint32 `json:"vsockCid"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		stopVM(p.SandboxID)
		stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "deleted"}

	default:
		errMsg = "unknown op: " + c.Op
	}

	status := "done"
	if errMsg != "" { status = "failed" }
	body := map[string]any{
		"commandId":    c.ID,
		"status":       status,
		"result":       result,
		"errorMessage": errMsg,
	}
	if stateUpdate != nil { body["sandboxStateUpdate"] = stateUpdate }
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/commands/complete", hostID), body, nil); err != nil {
		log.Printf("[host-agent] complete error: %v", err)
	}
}

// ───────────────────────── Cloud Hypervisor ─────────────────────────

// startVM returns (internalIP, error).
func startVM(sandboxID string, cpu, ramMb int, kernelPath, rootfsPath string, vsockCid uint32) (string, error) {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, 0755); err != nil { return "", err }
	apiSock := filepath.Join(jailDir, "api.sock")
	vsockSock := filepath.Join(jailDir, "vsock.sock")
	overlayPath := filepath.Join(jailDir, "rootfs.ext4")

	// reflink-clone the template rootfs (XFS reflink=1 makes this O(1))
	clone := exec.Command("cp", "--reflink=auto", rootfsPath, overlayPath)
	if out, err := clone.CombinedOutput(); err != nil {
		return "", fmt.Errorf("clone rootfs: %w: %s", err, out)
	}

	// Network: allocate IP + create TAP attached to dnah-br0
	ipOct, ip, mac, err := allocIP()
	if err != nil { return "", err }
	tapName := fmt.Sprintf("dnah-tap-%d", vsockCid&0xffff) // fits in 15-char IFNAMSIZ
	if err := setupTAP(tapName, mac); err != nil {
		releaseIP(ipOct); return "", fmt.Errorf("setupTAP: %w", err)
	}

	// Network config passed via custom kernel cmdline tokens — dnah-init parses these.
	netCmdline := fmt.Sprintf("dnah_ip=%s dnah_gw=%s dnah_mask=24", ip, hostGwIP)

	args := []string{
		"--api-socket", apiSock,
		"--kernel", kernelPath,
		"--disk", fmt.Sprintf("path=%s,readonly=off,image_type=raw", overlayPath),
		"--cmdline", "console=ttyS0 root=/dev/vda rw init=/sbin/dnah-init quiet " + netCmdline,
		"--cpus", fmt.Sprintf("boot=%d", cpu),
		"--memory", fmt.Sprintf("size=%dM,thp=on", ramMb),
		"--net", fmt.Sprintf("tap=%s,mac=%s", tapName, mac),
		"--vsock", fmt.Sprintf("cid=%d,socket=%s", vsockCid, vsockSock),
		"--serial", "off", "--console", "off",
		"--seccomp", "true",
	}
	cmd := exec.Command(chBinary, args...)
	cmd.Stdout, cmd.Stderr = openLog(jailDir, "ch.log"), openLog(jailDir, "ch.log")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		teardownTAP(tapName); releaseIP(ipOct)
		return "", fmt.Errorf("ch start: %w", err)
	}

	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd: cmd, jailDir: jailDir, apiSock: apiSock,
		vsockCid: vsockCid, tapName: tapName, ip: ip, mac: mac,
	}
	vmsMu.Unlock()

	log.Printf("[host-agent] sandbox %s started (pid=%d cid=%d ip=%s tap=%s)",
		sandboxID, cmd.Process.Pid, vsockCid, ip, tapName)
	return ip, nil
}

func stopVM(sandboxID string) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	delete(vms, sandboxID)
	vmsMu.Unlock()
	if !ok { return }
	if v.cmd != nil && v.cmd.Process != nil {
		_ = syscall.Kill(-v.cmd.Process.Pid, syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _, _ = v.cmd.Process.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			_ = syscall.Kill(-v.cmd.Process.Pid, syscall.SIGKILL)
		}
	}
	if v.tapName != "" { teardownTAP(v.tapName) }
	if v.ip != "" {
		var oct int; fmt.Sscanf(v.ip, "10.42.0.%d", &oct)
		if oct > 0 { releaseIP(oct) }
	}
	_ = os.RemoveAll(v.jailDir)
	log.Printf("[host-agent] sandbox %s stopped (released ip=%s tap=%s)", sandboxID, v.ip, v.tapName)
}

// ───────────────────────── vsock to in-VM agent ─────────────────────────
//
// Cloud Hypervisor's --vsock cid=N,socket=PATH bridges guest virtio-vsock through
// a unix socket on the host. To reach guest port P from host:
//   1. Connect to PATH (unix socket)
//   2. Send "CONNECT <P>\n"
//   3. Read "OK <local-port>\n" reply line
//   4. Then it's a raw byte stream to the guest agent

const guestPort = 8000

type guestReq struct {
	Op        string   `json:"op"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
}
type guestResp struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error,omitempty"`
}

// dialGuest connects to the guest agent via CH's unix-socket vsock bridge.
// vmJailDir contains vsock.sock; ignored cid (kept for API symmetry).
func dialGuestUnix(vsockSock string, port int, timeout time.Duration) (net.Conn, error) {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		conn, err := net.Dial("unix", vsockSock)
		if err != nil { lastErr = err; time.Sleep(100 * time.Millisecond); continue }
		// Send CONNECT line
		conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		if _, err := conn.Write([]byte(fmt.Sprintf("CONNECT %d\n", port))); err != nil {
			conn.Close(); lastErr = err; time.Sleep(100 * time.Millisecond); continue
		}
		// Read reply line "OK <port>\n" or "ERR\n"
		conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, 64)
		n, err := conn.Read(buf)
		if err != nil { conn.Close(); lastErr = err; time.Sleep(100 * time.Millisecond); continue }
		reply := string(buf[:n])
		if !strings.HasPrefix(reply, "OK ") {
			conn.Close()
			lastErr = fmt.Errorf("CONNECT reply: %q", reply)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		// Clear deadlines for app-level use
		conn.SetReadDeadline(time.Time{}); conn.SetWriteDeadline(time.Time{})
		return conn, nil
	}
	return nil, fmt.Errorf("guest unix=%s port=%d unreachable after %s: %v", vsockSock, port, timeout, lastErr)
}

// jailDirFor returns the per-VM directory.
func vsockSockFor(sandboxID string) string {
	return filepath.Join(dataRoot, "vms", sandboxID, "vsock.sock")
}

func waitForGuestReady(sandboxID string, timeout time.Duration) bool {
	conn, err := dialGuestUnix(vsockSockFor(sandboxID), guestPort, timeout)
	if err != nil {
		log.Printf("[host-agent] dial guest %s failed: %v", sandboxID, err)
		return false
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "ping"}); err != nil { return false }
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil { return false }
	return r.OK
}

func guestExec(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
	conn, err := dialGuestUnix(vsockSockFor(sandboxID), guestPort, 5*time.Second)
	if err != nil { return nil, err }
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: cmd, TimeoutMs: int(timeout.Milliseconds())}); err != nil { return nil, err }
	var r guestResp
	if err := readJSON(conn, &r, timeout+3*time.Second); err != nil { return nil, err }
	return map[string]any{
		"stdout":    r.Stdout,
		"stderr":    r.Stderr,
		"exit_code": r.ExitCode,
		"error":     r.Error,
	}, nil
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
	c.SetReadDeadline(time.Now().Add(deadline))
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(c, hdr); err != nil { return err }
	n := binary.BigEndian.Uint32(hdr)
	if n > 16*1024*1024 { return fmt.Errorf("response too large: %d", n) }
	buf := make([]byte, n)
	if _, err := io.ReadFull(c, buf); err != nil { return err }
	return json.Unmarshal(buf, v)
}

// ───────────────────────── Helpers ─────────────────────────

func envOr(k, def string) string { if v := os.Getenv(k); v != "" { return v }; return def }

func openLog(dir, name string) *os.File {
	f, _ := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	return f
}

func postJSON(path string, body, out any) error {
	var buf bytes.Buffer
	if body != nil { _ = json.NewEncoder(&buf).Encode(body) }
	req, err := http.NewRequest("POST", cpURL+path, &buf)
	if err != nil { return err }
	req.Header.Set("Authorization", "Bearer "+adminToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil { return err }
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("status=%d body=%s", resp.StatusCode, b)
	}
	if out != nil { return json.NewDecoder(resp.Body).Decode(out) }
	return nil
}

func hostCapacity() (cpu, ramMb, diskGb int) {
	// Simple: parse /proc/cpuinfo + /proc/meminfo + df
	cpu = func() int {
		b, _ := os.ReadFile("/proc/cpuinfo")
		return strings.Count(string(b), "processor\t:")
	}()
	ramMb = func() int {
		b, _ := os.ReadFile("/proc/meminfo")
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "MemTotal:") {
				var kb int; fmt.Sscanf(line, "MemTotal: %d kB", &kb); return kb / 1024
			}
		}
		return 0
	}()
	out, _ := exec.Command("sh", "-c", "df -BG --output=avail /var/dnah/data 2>/dev/null | tail -1 | tr -d 'G '").Output()
	fmt.Sscanf(string(bytes.TrimSpace(out)), "%d", &diskGb)
	return
}

func detectPublicIP() string {
	// Plain-text IP endpoint
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Get("https://api.ipify.org")
	if err != nil { return "" }
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	ip := strings.TrimSpace(string(b))
	if net.ParseIP(ip) != nil { return ip }
	return ""
}
