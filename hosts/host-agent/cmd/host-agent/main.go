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
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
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
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kubet/daytonah/hosts/host-agent/internal/s3"
)


const (
	agentVersion = "0.1.0"
	chBinary     = "/usr/local/bin/cloud-hypervisor"
)

var (
	cpURL       = envOr("CONTROL_PLANE_URL", "http://127.0.0.1:3000")
	adminToken  = envOr("ADMIN_TOKEN", "dev_admin_token_change_me")
	hostID      = envOr("HOST_ID", "")
	region      = envOr("REGION", "fr-par")
	zone        = envOr("ZONE", "fr-par-2")
	publicIP    = envOr("PUBLIC_IP", "")
	dataRoot    = envOr("DATA_ROOT", "/var/dnah/data")
	hostIDFile  = envOr("HOST_ID_FILE", "/var/lib/daytonah/host-id")
)

// loadOrInitHostID reads /var/lib/daytonah/host-id (persisted across restarts)
// or returns "" so register() will create a new one.
func loadHostID() string {
	if hostID != "" { return hostID }
	if b, err := os.ReadFile(hostIDFile); err == nil { return strings.TrimSpace(string(b)) }
	return ""
}
func saveHostID(id string) {
	_ = os.MkdirAll(filepath.Dir(hostIDFile), 0755)
	_ = os.WriteFile(hostIDFile, []byte(id), 0644)
}

// In-memory registry of running VM processes (by sandbox id).
type vmEntry struct {
	cmd      *exec.Cmd
	// virtiofsdCmd is the per-sandbox virtio-fs daemon. It exports
	// <jailDir>/share to the guest (mounted at /mnt/dnah-share by dnah-init).
	// nil when the host-agent was built/run against an older spawn path; we
	// always start one on new spawns.
	virtiofsdCmd *exec.Cmd
	jailDir  string
	apiSock  string
	vsockCid uint32
	tapName  string
	ip       string  // 10.42.0.X
	mac      string
	// cpu + ramMb track the resource spec so we can recreate the per-VM
	// cgroup scope on stop/start cycles (loadAndResume). 0 when launched
	// by older code paths that didn't carry the spec through.
	cpu   int
	ramMb int
}
var (
	vmsMu sync.Mutex
	vms   = map[string]*vmEntry{}

	// Per-host IP allocator over the full /16: 10.42.[1..254].[1..254].
	// We reserve 10.42.0.0/24 for the host (gateway, infra) and skip .0/.255 octets.
	// nextIPNum advances through the /16; usedIPs tracks the encoded number.
	// IP_OFFSET env shifts the start (multi-host on shared bridge: each host gets a
	// disjoint range via different IP_OFFSET values).
	ipMu       sync.Mutex
	ipOffset   = parseEnvInt("IP_OFFSET", 0)
	nextIPNum  = ((1 << 8) | 1) + ipOffset
	usedIPs    = map[int]bool{}

	// S3 client for cross-host archive offload (Scaleway / R2 / AWS / MinIO).
	// nil when DNAH_S3_* env vars aren't set — in that case archive falls back
	// to local-only and unarchive cross-host fails fast with a clear error.
	s3Client *s3.Client
)

func parseEnvInt(k string, dflt int) int {
	v := os.Getenv(k)
	if v == "" { return dflt }
	n := 0
	fmt.Sscanf(v, "%d", &n)
	return n
}

const (
	bridgeName = "dnah-br0"
	hostGwIP   = "10.42.0.1"
	netmask    = "255.255.0.0" // /16
	netmaskBits = 16
	ipMaxNum    = (255 << 8) | 254
	ipMinNum    = (1 << 8) | 1
)

// encodeIP returns the dotted-quad for a numeric position in 10.42.X.Y.
func encodeIP(n int) string {
	return fmt.Sprintf("10.42.%d.%d", (n>>8)&0xff, n&0xff)
}

// allocIP returns (ipNum, ip, mac, error). The returned ipNum is the encoded
// position used for releaseIP. MAC encodes the last two octets of the IP so
// that mac↔ip is recoverable on snapshot restore: 02:42:00:00:HI:LO.
func allocIP() (int, string, string, error) {
	ipMu.Lock()
	defer ipMu.Unlock()
	// Try up to a wide window so we don't loop forever on a near-full pool.
	for tries := 0; tries < (ipMaxNum - ipMinNum + 1); tries++ {
		n := nextIPNum
		nextIPNum++
		if nextIPNum > ipMaxNum { nextIPNum = ipMinNum }
		// Skip .0 and .255 host octets (broadcast/network addresses).
		lo := n & 0xff
		if lo == 0 || lo == 255 { continue }
		if usedIPs[n] { continue }
		usedIPs[n] = true
		ip := encodeIP(n)
		hi := (n >> 8) & 0xff
		mac := fmt.Sprintf("02:42:00:00:%02x:%02x", hi, lo)
		return n, ip, mac, nil
	}
	return 0, "", "", fmt.Errorf("no free IPs in pool (/16 exhausted)")
}

func releaseIP(o int) {
	ipMu.Lock(); delete(usedIPs, o); ipMu.Unlock()
}

// Env vars stashed per-sandbox between the sandbox.create command arriving and
// startVM running. Drained on use. dnah-init in the guest decodes them and
// writes to /etc/environment.
var (
	envVarsMu       sync.Mutex
	pendingEnvVars  = map[string]map[string]string{}
)

func consumePendingEnv(sandboxID string) string {
	envVarsMu.Lock(); defer envVarsMu.Unlock()
	m, ok := pendingEnvVars[sandboxID]
	if !ok || len(m) == 0 { return "" }
	delete(pendingEnvVars, sandboxID)
	pairs := make([]string, 0, len(m))
	for k, v := range m {
		// Skip anything with '&' or NUL that would corrupt the encoding.
		if strings.ContainsAny(k+v, "&\x00") { continue }
		pairs = append(pairs, k+"="+v)
	}
	if len(pairs) == 0 { return "" }
	return base64.StdEncoding.EncodeToString([]byte(strings.Join(pairs, "&")))
}

func setupTAP(tapName, mac string) error {
	// Idempotent: if a TAP with this name exists (orphan from a previous failed
	// create whose cleanup didn't run), delete it first. Avoids EBUSY collisions
	// under burst load. Anything actively using a TAP with this exact name was
	// already broken — its CH process needs cleanup anyway.
	exec.Command("ip", "link", "del", "dev", tapName).Run()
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
	// Clean any per-TAP egress chain on the way out.
	chain := egressChainName(tapName)
	exec.Command("nft", "delete", "chain", "inet", "daytonah_filter", chain).Run()
}

// applyEgressPolicy programs nftables to enforce a per-sandbox egress policy.
//
// We use a dedicated chain per sandbox (named after its TAP), hooked into the
// inet daytonah_filter forward chain. Rules apply to traffic coming OUT of the
// sandbox (iifname == tap). This is the same threat-model coverage as CubeVS's
// eBPF egress firewall — cross-tenant isolation is already enforced by the
// bridge↔bridge drop in 03-network.sh; this adds per-sandbox outbound CIDR
// allow/deny.
//
//   mode="allow", cidrs=["10.0.0.0/8"]      → deny those cidrs, allow everything else
//   mode="deny",  cidrs=["0.0.0.0/0"]       → deny everything (kill all egress)
//   mode="deny",  cidrs=["1.1.1.1/32"]      → only allow 1.1.1.1, deny everything else
func applyEgressPolicy(sandboxID, mode string, cidrs []string) error {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok { return fmt.Errorf("sandbox %s not running on this host", sandboxID) }
	if mode != "allow" && mode != "deny" { return fmt.Errorf("mode must be allow|deny") }
	chain := egressChainName(v.tapName)
	// 1. Drop any existing rules in our chain (idempotent).
	exec.Command("nft", "delete", "chain", "inet", "daytonah_filter", chain).Run()
	// 2. Create a fresh regular chain (no hook — we jump into it from forward).
	if out, err := exec.Command("nft", "add", "chain", "inet", "daytonah_filter", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("create chain: %w: %s", err, out)
	}
	// 3. Per-CIDR rules.
	for _, cidr := range cidrs {
		var verdict string
		if mode == "allow" { verdict = "drop" } else { verdict = "accept" }
		args := []string{"add", "rule", "inet", "daytonah_filter", chain, "ip", "daddr", cidr, verdict}
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("rule %s %s: %w: %s", cidr, verdict, err, out)
		}
	}
	// 4. Default verdict for traffic that didn't match any CIDR.
	def := "accept"; if mode == "deny" { def = "drop" }
	if out, err := exec.Command("nft", "add", "rule", "inet", "daytonah_filter", chain, def).CombinedOutput(); err != nil {
		return fmt.Errorf("default %s: %w: %s", def, err, out)
	}
	// 5. Hook chain into forward — INSERTED at the top so it runs BEFORE the
	// generic "iifname dnah-br0 oifname ext accept" rule (which would otherwise
	// short-circuit the per-sandbox check). Cleanup first: remove any existing
	// jump rules for this TAP (handle-based delete since nft has no predicate-delete).
	cleanExistingJumps(v.tapName)
	if out, err := exec.Command("nft", "insert", "rule", "inet", "daytonah_filter", "forward",
		"iifname", v.tapName, "jump", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("hook chain: %w: %s", err, out)
	}
	log.Printf("[host-agent] egress policy applied: sbx=%s tap=%s mode=%s cidrs=%v", sandboxID, v.tapName, mode, cidrs)
	return nil
}

// egressChainName returns a stable nft chain name derived from a TAP name. nft
// chain names must be ≤ 32 chars and match [A-Za-z0-9_]+.
func egressChainName(tapName string) string {
	s := strings.ReplaceAll(tapName, "-", "_")
	if len(s) > 32 { s = s[:32] }
	return "egress_" + s
}

// cleanExistingJumps removes any rules in the forward chain that match
// `iifname <tap> jump …`. Used before inserting a fresh jump so we don't
// accumulate duplicates across re-applies of the policy.
func cleanExistingJumps(tapName string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "daytonah_filter", "forward").Output()
	if err != nil { return }
	for _, line := range strings.Split(string(out), "\n") {
		// Looking for: `iifname "tap-X" jump egress_tap_X # handle N`
		if !strings.Contains(line, "iifname \""+tapName+"\" jump ") { continue }
		hi := strings.Index(line, "# handle ")
		if hi < 0 { continue }
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "inet", "daytonah_filter", "forward", "handle", handle).Run()
	}
}

// tuneKSM sets aggressive KSM parameters at startup. Default is pages_to_scan=100 +
// sleep_millisecs=100; we crank it up so cross-clone page dedup converges faster
// after pool refills or burst-create. Costs a small amount of CPU on otherwise-idle
// cores, gains a lot of memory back. Best-effort — silently skips if /sys/kernel/mm/ksm
// isn't writable (non-host environments).
func tuneKSM() {
	writes := map[string]string{
		"/sys/kernel/mm/ksm/run":              "1",
		"/sys/kernel/mm/ksm/pages_to_scan":    "2000",
		"/sys/kernel/mm/ksm/sleep_millisecs":  "20",
		"/sys/kernel/mm/ksm/merge_across_nodes": "1",
	}
	for path, val := range writes {
		_ = os.WriteFile(path, []byte(val), 0644)
	}
	log.Printf("[host-agent] KSM tuned (pages_to_scan=2000, sleep=20ms)")
}

func main() {
	if publicIP == "" {
		publicIP = detectPublicIP()
	}
	log.Printf("[host-agent] v%s host_id=%s region=%s/%s public_ip=%s", agentVersion, hostID, region, zone, publicIP)
	tuneKSM()
	initLaunchMode()

	// Init S3 client for cross-host archive offload. Optional — if env vars
	// aren't set we keep the local-only behaviour. Logged either way so
	// the operator can see whether offload is on without grepping config.
	if cfg := s3.FromEnv(); cfg.Enabled() {
		c, err := s3.New(cfg)
		if err != nil {
			log.Printf("[host-agent] s3: init failed (%v) — archive will be local-only", err)
		} else {
			s3Client = c
			log.Printf("[host-agent] s3: enabled bucket=%s endpoint=%s region=%s prefix=%q",
				cfg.Bucket, cfg.Endpoint, cfg.Region, cfg.Prefix)
		}
	} else {
		log.Printf("[host-agent] s3: disabled (no DNAH_S3_ENDPOINT/BUCKET/ACCESS_KEY) — archive is local-only")
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	// 1. Register (reuse persisted host id if any)
	hostID = loadHostID()
	id, err := register()
	if err != nil { log.Fatalf("register: %v", err) }
	hostID = id
	saveHostID(hostID)
	log.Printf("[host-agent] registered as %s", hostID)

	// 1.5. Recover in-memory vms map for any CH process still alive on disk.
	// Lets stop/exec/file ops keep working across host-agent restarts.
	recoverRunningVMs()
	// 1.6. Sweep orphaned CH processes — any cloud-hypervisor not matching a
	// vmEntry we recovered above is leftover from prior runs and would slowly
	// OOM the host. Run at startup AND every 60 s so a slow leak doesn't pile
	// up between restarts.
	sweepOrphanCH()
	go func() {
		t := time.NewTicker(60 * time.Second)
		for range t.C { sweepOrphanCH() }
	}()
	// 1.7. Sweep orphan tuntap devices — created by setupTAP but never
	// successfully claimed by CH (rootfs flock, bridge cap, OOM, …). Without
	// this they leak indefinitely and eventually saturate the 1024-port
	// bridge cap → every new spawn fails with RTNETLINK Exchange full.
	// Boot-time + every 5 min.
	sweepOrphanTaps()
	go func() {
		t := time.NewTicker(5 * time.Minute)
		for range t.C { sweepOrphanTaps() }
	}()
	// CH binds the vsock unix socket with mode 0600 owned by root. Every 2 s
	// scan jail dirs and chmod any vsock.sock to 0666 so the control-plane
	// (running as ubuntu) can dial it. The per-spawn goroutine inside
	// startVM races CH under load; this catches the stragglers.
	go func() {
		t := time.NewTicker(2 * time.Second)
		for range t.C {
			entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
			if err != nil { continue }
			for _, e := range entries {
				if !e.IsDir() || !strings.HasPrefix(e.Name(), "sbx_") { continue }
				p := filepath.Join(dataRoot, "vms", e.Name(), "vsock.sock")
				st, err := os.Stat(p)
				if err != nil { continue }
				if st.Mode().Perm() != 0o666 {
					_ = os.Chmod(p, 0o666)
				}
			}
		}
	}()
	initGPUPool()

	// 2. Vsock-RPC HTTPS proxy. Lets a control plane on a different machine
	//    reach the per-sandbox vsock socket (which is a unix path on THIS
	//    host). Set DNAH_VSOCK_RPC_LISTEN=:18048 to enable; an unset value
	//    keeps the same-box deployment (control plane dials unix socket
	//    directly via the chmod-0666'd path). Defence in depth:
	//      - this listener should be reachable only from the CP IP (nft +
	//        Scaleway security group),
	//      - TLS with a pinned self-signed cert (DNAH_VSOCK_RPC_TLS_CERT /
	//        _KEY) terminates here,
	//      - Bearer ADMIN_TOKEN required per request,
	//      - URL is scoped to a single sandboxId; the proxy refuses anything
	//        that doesn't have a matching local vsock socket.
	if addr := os.Getenv("DNAH_VSOCK_RPC_LISTEN"); addr != "" {
		go startVsockRPCProxy(addr)
	}

	// 3. Heartbeat loop
	go heartbeatLoop(ctx)

	// 4. Command poll loop
	pollLoop(ctx)
}

// ───────────────────────── Control plane RPC ─────────────────────────

func register() (string, error) {
	cpu, ram, disk := hostCapacity()
	gpuPCIs := detectGPUs()
	body := map[string]any{
		"id":           hostID,
		"region":       region,
		"zone":         zone,
		"publicIp":     publicIP,
		"cpuTotal":     cpu,
		"ramTotalMb":   ram,
		"diskTotalGb":  disk,
		"gpuTotal":     len(gpuPCIs),
		"agentVersion": agentVersion,
		"metadata":     map[string]any{"dataRoot": dataRoot, "gpuPCIs": gpuPCIs},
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
			vmsMu.Lock()
			owned := make([]string, 0, len(vms))
			for id := range vms { owned = append(owned, id) }
			vmsMu.Unlock()
			var resp struct{ Stale []string `json:"stale"` }
			body := map[string]any{ "ownedSandboxes": owned }
			if err := postJSON(fmt.Sprintf("/internal/hosts/%s/heartbeat", hostID), body, &resp); err != nil { continue }
			for _, sid := range resp.Stale {
				log.Printf("[host-agent] heartbeat: control plane says %s is stale — reaping", sid)
				reapStaleVM(sid)
			}
		}
	}
}

// reapStaleVM kills the CH for a sandbox the control plane no longer claims,
// removes the vmEntry, and best-effort-cleans the on-disk vmdir. Used by the
// heartbeat reconciliation path to drain orphans left over from races between
// host-agent restarts and sandbox deletes.
func reapStaleVM(sandboxID string) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	if ok { delete(vms, sandboxID) }
	vmsMu.Unlock()
	if !ok { return }
	// Kill the CH process associated with this api.sock
	if out, err := exec.Command("pgrep", "-f", v.apiSock).Output(); err == nil {
		for _, pid := range strings.Fields(string(out)) {
			if p, err := strconv.Atoi(pid); err == nil { syscall.Kill(p, syscall.SIGKILL) }
		}
	}
	if v.tapName != "" { _ = exec.Command("sudo", "ip", "link", "del", v.tapName).Run() }
	_ = os.RemoveAll(v.jailDir)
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
			time.Sleep(25 * time.Millisecond)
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
	t0 := time.Now()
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
			Gpus       int    `json:"gpus"`
			VsockCid   uint32 `json:"vsockCid"`
			KernelPath string `json:"kernelPath"`
			RootfsPath string `json:"rootfsPath"`
			EnvVars    map[string]string `json:"envVars"`
			Volumes    []struct {
				ID          string `json:"id"`
				BackingPath string `json:"backingPath"`
				MountPath   string `json:"mountPath"`
			} `json:"volumes"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		vols := make([]volumeAttach, 0, len(p.Volumes))
		for _, v := range p.Volumes {
			vols = append(vols, volumeAttach{ID: v.ID, BackingPath: v.BackingPath, MountPath: v.MountPath})
		}
		// Stash envVars for startVM to fold into the kernel cmdline.
		if p.EnvVars != nil {
			envVarsMu.Lock(); pendingEnvVars[p.SandboxID] = p.EnvVars; envVarsMu.Unlock()
		}
		ip, err := startVM(p.SandboxID, p.CPU, p.RamMb, p.Gpus, p.KernelPath, p.RootfsPath, p.VsockCid, vols)
		log.Printf("[perf] %s startVM=%dms", p.SandboxID, time.Since(t0).Milliseconds())
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			tReady := time.Now()
			ready := waitForGuestReady(p.SandboxID, guestReadyTimeout())
			log.Printf("[perf] %s waitGuestReady=%dms total=%dms", p.SandboxID, time.Since(tReady).Milliseconds(), time.Since(t0).Milliseconds())
			if ready {
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			} else {
				errMsg = fmt.Sprintf("in-VM agent didn't respond within %s", guestReadyTimeout())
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

	case "sandbox.snapshot":
		var p struct {
			SandboxID     string   `json:"sandboxId"`
			SnapshotID    string   `json:"snapshotId"`
			ScrubEnv      []string `json:"scrubEnv,omitempty"`
			ClearTmp      bool     `json:"clearTmp,omitempty"`
			ClearSSHKeys  bool     `json:"clearSshKeys,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// Per-source mutex: parallel /fork calls each post their own
		// sandbox.snapshot command. Without serialization here, two
		// concurrent ch-remote pause calls collide and CH returns
		// "InvalidStateTransition(Paused, Paused)". Keep the critical
		// section to the pause→snapshot→resume cycle inside snapshotVM
		// — a single VM can only be paused by one caller at a time.
		mu, release := snapTemplateLock("snap:" + p.SandboxID)
		mu.Lock()
		res, err := snapshotVM(p.SandboxID, p.SnapshotID, p.ScrubEnv, p.ClearTmp, p.ClearSSHKeys)
		release()    // unlock + reap the per-sandbox map entry
		if err != nil { errMsg = err.Error() } else { result = res }

	case "sandbox.restore":
		var p struct {
			SandboxID  string `json:"sandboxId"`
			SnapshotID string `json:"snapshotId"`
			VsockCid   uint32 `json:"vsockCid"`
			KernelPath string `json:"kernelPath"`
			RootfsPath string `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		ip, err := restoreVM(p.SandboxID, p.SnapshotID, p.VsockCid, false, "", p.KernelPath, p.RootfsPath)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if waitForGuestReady(p.SandboxID, guestReadyTimeout()) {
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		} else {
			errMsg = fmt.Sprintf("in-VM agent didn't respond within %s after restore", guestReadyTimeout())
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		}

	case "sandbox.clone":
		var p struct {
			SourceSandboxID string `json:"sourceSandboxId"`
			SandboxID       string `json:"sandboxId"`
			SnapshotID      string `json:"snapshotId"`
			VsockCid        uint32 `json:"vsockCid"`
			KernelPath      string `json:"kernelPath"`
			RootfsPath      string `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		ip, err := restoreVM(p.SandboxID, p.SnapshotID, p.VsockCid, true, p.SourceSandboxID, p.KernelPath, p.RootfsPath)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if waitForGuestReady(p.SandboxID, guestReadyTimeout()) {
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		} else {
			errMsg = fmt.Sprintf("in-VM agent didn't respond within %s after clone", guestReadyTimeout())
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		}

	case "sandbox.archive":
		// Tar+zstd the sandbox's vms/<id>/ dir → archive/<id>.tar.zst, then
		// upload to S3 (if configured) so cross-host restore works, then
		// remove the local hot dir AND the local archive copy. Sandbox must
		// already be stopped (no live CH). Daytona-style: archive is the
		// "source of truth in object storage" tier.
		var p struct{ SandboxID string `json:"sandboxId"` }
		_ = json.Unmarshal(c.Payload, &p)
		src := filepath.Join(dataRoot, "vms", p.SandboxID)
		archDir := filepath.Join(dataRoot, "archive")
		_ = os.MkdirAll(archDir, 0755)
		archPath := filepath.Join(archDir, p.SandboxID+".tar.zst")
		out, err := exec.Command("tar", "-I", "zstd -T0", "-cf", archPath, "-C", filepath.Join(dataRoot, "vms"), p.SandboxID).CombinedOutput()
		if err != nil {
			errMsg = fmt.Sprintf("archive tar: %v: %s", err, string(out))
			break
		}
		fi, _ := os.Stat(archPath)
		var s3Key string
		var s3ETag string
		if s3Client != nil {
			s3Key = s3Client.Key("archives", p.SandboxID+".tar.zst")
			t0 := time.Now()
			etag, n, uerr := s3Client.Upload(context.Background(), archPath, s3Key)
			if uerr != nil {
				errMsg = fmt.Sprintf("archive s3 upload: %v", uerr)
				break
			}
			s3ETag = etag
			log.Printf("[host-agent] sandbox %s archive uploaded to s3://%s/%s (%d bytes, %dms)",
				p.SandboxID, s3Client.Bucket(), s3Key, n, time.Since(t0).Milliseconds())
			// Cross-host: with S3 holding the master copy, drop the local
			// archive too — keeps host disk usage proportional to active
			// sandboxes only. unarchive will re-fetch on demand.
			_ = os.Remove(archPath)
		}
		result = map[string]any{
			"ok": true, "path": archPath,
			"sizeBytes": func() int64 { if fi != nil { return fi.Size() }; return 0 }(),
			"s3Bucket": func() string { if s3Client != nil { return s3Client.Bucket() }; return "" }(),
			"s3Key":    s3Key,
			"s3ETag":   s3ETag,
		}
		_ = os.RemoveAll(src)
		log.Printf("[host-agent] sandbox %s archived (local=%s s3Key=%s)", p.SandboxID, archPath, s3Key)
		stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "archived"}

	case "sandbox.unarchive":
		// Reverse: extract archive/<id>.tar.zst back into vms/<id>/. If the
		// local copy is missing AND we have an s3 key, fetch from S3 first —
		// that's how a different host (re-scheduled by the control plane
		// after the original host went away) can restore the same sandbox.
		var p struct {
			SandboxID string `json:"sandboxId"`
			S3Key     string `json:"s3Key,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		archPath := filepath.Join(dataRoot, "archive", p.SandboxID+".tar.zst")
		if _, err := os.Stat(archPath); err != nil {
			if s3Client == nil || p.S3Key == "" {
				errMsg = fmt.Sprintf("archive not found locally and no s3 key: %s", archPath)
				break
			}
			t0 := time.Now()
			n, derr := s3Client.Download(context.Background(), p.S3Key, archPath)
			if derr != nil {
				errMsg = fmt.Sprintf("archive s3 download: %v", derr)
				break
			}
			log.Printf("[host-agent] sandbox %s archive fetched from s3://%s/%s (%d bytes, %dms)",
				p.SandboxID, s3Client.Bucket(), p.S3Key, n, time.Since(t0).Milliseconds())
		}
		_ = os.MkdirAll(filepath.Join(dataRoot, "vms"), 0755)
		out, err := exec.Command("tar", "-I", "zstd -T0", "-xf", archPath, "-C", filepath.Join(dataRoot, "vms")).CombinedOutput()
		if err != nil {
			errMsg = fmt.Sprintf("unarchive tar: %v: %s", err, string(out))
			break
		}
		// Keep the local copy as a hot cache — next archive cycle can re-use
		// it if nothing changed. S3 is the master, this is just convenience.
		result = map[string]any{"ok": true}
		log.Printf("[host-agent] sandbox %s unarchived from %s", p.SandboxID, archPath)

	case "sandbox.backup":
		// Continuous filesystem backup of a *running* sandbox.
		//
		// We pause the VM via ch-remote (tens of ms), reflink-copy rootfs.ext4
		// (O(1) on XFS), resume, then tar+zstd the copy and ship it to S3.
		// Sandbox is back to serving requests before the upload starts.
		//
		// Why filesystem-only and not CH snapshot+memory: CH 51.1 vsock
		// devices don't survive snapshot/restore reliably — the in-VM
		// agent's listener silently goes deaf after restore even though the
		// process is up. File-level backup is what most agent workloads
		// actually need (durable disk; throw-away RAM) and it restores
		// reliably via a fresh boot path.
		var p struct{ SandboxID string `json:"sandboxId"` }
		_ = json.Unmarshal(c.Payload, &p)
		if s3Client == nil {
			errMsg = "sandbox.backup needs DNAH_S3_* configured (no point taking a backup that can't survive host loss)"
			break
		}
		vmsMu.Lock(); v, ok := vms[p.SandboxID]; vmsMu.Unlock()
		if !ok || v.apiSock == "" {
			errMsg = fmt.Sprintf("sandbox %s not running on this host", p.SandboxID)
			break
		}
		bkDir := filepath.Join(dataRoot, "backups")
		_ = os.MkdirAll(bkDir, 0o755)
		stagingRootfs := filepath.Join(bkDir, p.SandboxID+".rootfs.ext4")
		liveRootfs := filepath.Join(v.jailDir, "rootfs.ext4")

		// Pre-pause: best-effort sync inside the guest to flush dirty pages.
		// guestSendRaw is short-deadline so a flaky agent doesn't block backup.
		_ = guestSendRaw(p.SandboxID, map[string]any{"op": "prep_snapshot"}, 5*time.Second)

		// Pause → reflink copy → resume. Reflink keeps the pause window O(1).
		t0 := time.Now()
		if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); err != nil {
			errMsg = fmt.Sprintf("backup pause: %v: %s", err, out)
			break
		}
		_ = os.Remove(stagingRootfs)
		cpErr := exec.Command("cp", "--reflink=auto", liveRootfs, stagingRootfs).Run()
		// Resume immediately — we want the pause window short even on cp failure.
		_, _ = exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").CombinedOutput()
		if cpErr != nil {
			errMsg = fmt.Sprintf("backup reflink copy: %v", cpErr)
			break
		}
		pausedMs := time.Since(t0).Milliseconds()

		// Tar+zstd the staged rootfs alongside a tiny meta.json so the
		// restore knows which template to fresh-boot against.
		metaPath := filepath.Join(bkDir, p.SandboxID+".meta.json")
		metaJSON, _ := json.Marshal(map[string]any{
			"sandboxId":  p.SandboxID,
			"vsockCid":   v.vsockCid,
			"capturedAt": time.Now().UTC().Format(time.RFC3339Nano),
			"format":     "rootfs+meta-v1",
		})
		_ = os.WriteFile(metaPath, metaJSON, 0o644)
		bkPath := filepath.Join(bkDir, p.SandboxID+".tar.zst")
		out, err := exec.Command("tar", "-I", "zstd -T0", "-cf", bkPath,
			"-C", bkDir, filepath.Base(stagingRootfs), filepath.Base(metaPath)).CombinedOutput()
		if err != nil {
			errMsg = fmt.Sprintf("backup tar: %v: %s", err, string(out))
			break
		}

		s3Key := s3Client.Key("backups", p.SandboxID+".tar.zst")
		etag, n, uerr := s3Client.Upload(context.Background(), bkPath, s3Key)
		if uerr != nil {
			errMsg = fmt.Sprintf("backup s3 upload: %v", uerr)
			break
		}
		log.Printf("[host-agent] sandbox %s backup uploaded (pause=%dms total=%dms %d bytes → s3://%s/%s)",
			p.SandboxID, pausedMs, time.Since(t0).Milliseconds(), n, s3Client.Bucket(), s3Key)
		// Drop local staging — S3 is the master.
		_ = os.Remove(stagingRootfs)
		_ = os.Remove(metaPath)
		_ = os.Remove(bkPath)
		result = map[string]any{
			"ok":        true,
			"s3Bucket":  s3Client.Bucket(),
			"s3Key":     s3Key,
			"s3ETag":    etag,
			"sizeBytes": n,
			"pausedMs":  pausedMs,
			"tookMs":    time.Since(t0).Milliseconds(),
		}

	case "sandbox.restore_from_backup":
		// Inverse of sandbox.backup. Filesystem-level restore: download the
		// tar from S3, extract rootfs.ext4 into the sandbox's jail dir,
		// then cold-boot via startVM (no CH snapshot restore — see the
		// comment in sandbox.backup for why we skip the memory image).
		// In-memory state is lost on purpose; everything on disk survives.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			S3Key      string `json:"s3Key"`
			VsockCid   uint32 `json:"vsockCid"`
			Cpu        int    `json:"cpu"`
			RamMb      int    `json:"ramMb"`
			Gpus       int    `json:"gpus"`
			KernelPath string `json:"kernelPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if s3Client == nil || p.S3Key == "" {
			errMsg = "restore_from_backup needs DNAH_S3_* configured AND a backup s3Key on the sandbox"
			break
		}
		bkDir := filepath.Join(dataRoot, "backups")
		_ = os.MkdirAll(bkDir, 0o755)
		bkPath := filepath.Join(bkDir, p.SandboxID+".tar.zst")
		t0 := time.Now()
		nb, derr := s3Client.Download(context.Background(), p.S3Key, bkPath)
		if derr != nil {
			errMsg = fmt.Sprintf("restore_from_backup s3 download: %v", derr)
			break
		}
		log.Printf("[host-agent] sandbox %s backup fetched from s3://%s/%s (%d bytes, %dms)",
			p.SandboxID, s3Client.Bucket(), p.S3Key, nb, time.Since(t0).Milliseconds())
		// Extract into a staging dir so we can validate before swapping into
		// the live jail. Tar contents: <id>.rootfs.ext4 + <id>.meta.json.
		stageDir, _ := os.MkdirTemp(bkDir, "restore-")
		out, err := exec.Command("tar", "-I", "zstd -T0", "-xf", bkPath, "-C", stageDir).CombinedOutput()
		if err != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup tar: %v: %s", err, string(out))
			break
		}
		_ = os.Remove(bkPath)
		stagedRootfs := filepath.Join(stageDir, p.SandboxID+".rootfs.ext4")
		if _, err := os.Stat(stagedRootfs); err != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup: rootfs missing in archive (%v)", err)
			break
		}

		// Hand the rootfs into the vmdir at the path startVM expects, then
		// cold-boot. startVM does its own reflink-clone of the template
		// rootfs by default; we replace that with our own backup rootfs by
		// pre-placing it where the cmd would have written. We pass the
		// staged file path AS the templateRootfsPath so startVM clones from
		// IT instead of the template's pristine image.
		stopVM(p.SandboxID) // safe even if not running
		ip, err := startVM(p.SandboxID, p.Cpu, p.RamMb, p.Gpus, p.KernelPath, stagedRootfs, p.VsockCid, nil)
		if err != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if waitForGuestReady(p.SandboxID, 30*time.Second) {
			_ = os.RemoveAll(stageDir)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			result = map[string]any{"ok": true, "ip": ip, "took_ms": time.Since(t0).Milliseconds()}
		} else {
			_ = os.RemoveAll(stageDir)
			errMsg = "restore_from_backup: in-VM agent didn't respond within 30s"
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg, "internalIp": ip}
		}

	case "sandbox.transfer":
		// Copy /var/dnah/data/vms/<id>/ to a given target path (used for cross-host
		// migration). Source host-agent does the copy because it runs as root and
		// has read access to /var/dnah/data/.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			TargetPath string `json:"targetPath"`
			TargetHost string `json:"targetHost"` // optional: ssh+rsync if non-empty
		}
		_ = json.Unmarshal(c.Payload, &p)
		src := filepath.Join(dataRoot, "vms", p.SandboxID)
		var out []byte
		var err error
		if p.TargetHost == "" || p.TargetHost == publicIP {
			// Same physical box: cp -a --reflink
			if err := os.MkdirAll(p.TargetPath, 0755); err != nil {
				errMsg = err.Error()
				break
			}
			out, err = exec.Command("cp", "-a", "--reflink=auto", src, p.TargetPath).CombinedOutput()
		} else {
			// Remote: rsync over ssh
			dst := fmt.Sprintf("%s:%s/", p.TargetHost, p.TargetPath)
			out, err = exec.Command("rsync", "-a", "-e", "ssh -o StrictHostKeyChecking=accept-new", src+"/", dst).CombinedOutput()
		}
		if err != nil { errMsg = fmt.Sprintf("transfer: %v: %s", err, string(out)) } else { result = map[string]any{"ok": true} }

	case "sandbox.delete_dir":
		// Remove a sandbox's jail dir on this host. Used for cleanup after migration.
		var p struct{ SandboxID string `json:"sandboxId"` }
		_ = json.Unmarshal(c.Payload, &p)
		_ = os.RemoveAll(filepath.Join(dataRoot, "vms", p.SandboxID))
		result = map[string]any{"ok": true}

	case "snapshot.delete":
		// Remove an on-disk snapshot dir. Without this, snapshot DB rows could
		// be deleted but the ~256MB+ snapshot blobs leaked on host disk forever.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			SnapshotID string `json:"snapshotId"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.SandboxID == "" || p.SnapshotID == "" || strings.ContainsAny(p.SandboxID+p.SnapshotID, "/\\") {
			errMsg = "invalid sandboxId/snapshotId"
		} else {
			snapPath := filepath.Join(dataRoot, "snapshots", p.SandboxID, p.SnapshotID)
			_ = os.RemoveAll(snapPath)
			result = map[string]any{"ok": true, "removed": snapPath}
		}

	case "sandbox.egress_policy":
		// Apply a per-sandbox egress policy as nftables rules on the sandbox's TAP.
		// Modes: "allow" (default-allow, deny listed cidrs) or "deny" (default-deny,
		// allow listed cidrs). Same threat-model coverage as CubeVS's eBPF egress.
		var p struct{
			SandboxID string `json:"sandboxId"`
			Mode      string `json:"mode"`            // "allow" or "deny"
			CIDRs     []string `json:"cidrs"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if err := applyEgressPolicy(p.SandboxID, p.Mode, p.CIDRs); err != nil {
			errMsg = err.Error()
		} else {
			result = map[string]any{"ok": true, "mode": p.Mode, "cidrs": p.CIDRs}
		}

	case "sandbox.stop":
		var p struct{ SandboxID string `json:"sandboxId"` }
		_ = json.Unmarshal(c.Payload, &p)
		if err := pauseAndSave(p.SandboxID); err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "errorMessage": errMsg}
		} else {
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "stopped"}
		}

	case "sandbox.start":
		var p struct{ SandboxID string `json:"sandboxId"` }
		_ = json.Unmarshal(c.Payload, &p)
		ip, err := loadAndResume(p.SandboxID)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		}

	case "template.snapshot":
		var p struct {
			SandboxID    string `json:"sandboxId"`
			TemplateName string `json:"templateName"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// Serialize on templateName: two builders snapshotting into the
		// SAME /var/dnah/data/snapshot-templates/<name>/ dir would race
		// the os.RemoveAll → MkdirAll → CH-snapshot sequence and corrupt
		// the on-disk artifact (audit P1). Sandbox-id-keyed serialization
		// only protected against same-sandbox parallel snapshot, not the
		// real risk: cross-sandbox same-template clobber.
		muT, releaseT := snapTemplateLock("tplsnap:" + p.TemplateName)
		muT.Lock()
		res, err := snapshotTemplate(p.SandboxID, p.TemplateName)
		releaseT()
		if err != nil { errMsg = err.Error() } else { result = res }
		stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "deleted"}

	case "template.build_from_spec":
		var p struct {
			TemplateID   string            `json:"templateId"`
			TemplateName string            `json:"templateName"`
			BaseImage    string            `json:"baseImage"`
			Steps        []map[string]any  `json:"steps"`
			Entrypoint   string            `json:"entrypoint"`
			ReadyCmd     string            `json:"readyCmd"`
			SizeMb       int               `json:"sizeMb"`
			RootfsPath   string            `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		res, err := buildTemplateFromSpec(p.TemplateID, p.TemplateName, p.BaseImage, p.Steps, p.Entrypoint, p.SizeMb, p.RootfsPath)
		if err != nil {
			errMsg = err.Error()
			result = map[string]any{"templateId": p.TemplateID, "buildLogs": res}
		} else {
			result = map[string]any{"templateId": p.TemplateID, "rootfsPath": p.RootfsPath, "buildLogs": res}
		}

	case "template.build_from_image":
		var p struct {
			TemplateID   string `json:"templateId"`
			TemplateName string `json:"templateName"`
			Image        string `json:"image"`
			Entrypoint   string `json:"entrypoint"`
			SizeMb       int    `json:"sizeMb"`
			RootfsPath   string `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		res, err := buildTemplateFromImage(p.TemplateID, p.TemplateName, p.Image, p.Entrypoint, p.SizeMb, p.RootfsPath)
		if err != nil {
			errMsg = err.Error()
			result = map[string]any{"templateId": p.TemplateID, "buildLogs": res}
		} else {
			result = map[string]any{"templateId": p.TemplateID, "rootfsPath": p.RootfsPath, "buildLogs": res}
		}

	case "sandbox.restore_clone":
		var p struct {
			SandboxID    string `json:"sandboxId"`
			TemplateName string `json:"templateName"`
			Cpu          int    `json:"cpu"`
			RamMb        int    `json:"ramMb"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		ip, err := restoreClone(p.SandboxID, p.TemplateName, p.Cpu, p.RamMb)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		}

	case "volume.create":
		var p struct {
			VolumeID string `json:"volumeId"`
			SizeGb   int    `json:"sizeGb"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		path, err := createVolume(p.VolumeID, p.SizeGb)
		if err != nil { errMsg = err.Error() } else {
			result = map[string]any{"path": path, "size_gb": p.SizeGb}
		}

	case "volume.delete":
		var p struct {
			VolumeID    string `json:"volumeId"`
			BackingPath string `json:"backingPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.BackingPath != "" {
			_ = os.Remove(p.BackingPath)
			log.Printf("[host-agent] volume %s deleted (%s)", p.VolumeID, p.BackingPath)
		}

	case "volume.attach":
		// Hot-attach a volume to a running sandbox via CH add-disk + guest mount.
		// We diff /dev/vd* before/after add-disk to learn the new device path
		// (CH's add-disk doesn't return the assigned letter), then mount in-VM.
		var p struct {
			SandboxID    string `json:"sandboxId"`
			VolumeID     string `json:"volumeId"`
			BackingPath  string `json:"backingPath"`
			MountPath    string `json:"mountPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		dev, err := attachVolume(p.SandboxID, p.VolumeID, p.BackingPath, p.MountPath)
		if err != nil { errMsg = err.Error() } else {
			result = map[string]any{"device_path": dev, "mount_path": p.MountPath}
		}

	case "volume.detach":
		// Reverse: umount in-VM, then ch-remote remove-disk.
		var p struct {
			SandboxID    string `json:"sandboxId"`
			VolumeID     string `json:"volumeId"`
			MountPath    string `json:"mountPath"`
			DevicePath   string `json:"devicePath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if err := detachVolume(p.SandboxID, p.VolumeID, p.MountPath, p.DevicePath); err != nil {
			errMsg = err.Error()
		} else {
			result = map[string]any{"detached": true}
		}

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

type volumeAttach struct {
	ID          string
	BackingPath string
	MountPath   string
}

// startVM returns (internalIP, error).
// httpStatusForFsErr maps filesystem errors to HTTP status codes so the
// share routes behave like a real REST API instead of always 500'ing.
func httpStatusForFsErr(err error) int {
	switch {
	case err == nil:                      return http.StatusOK
	case os.IsNotExist(err):              return http.StatusNotFound
	case os.IsPermission(err):            return http.StatusForbidden
	case os.IsExist(err):                 return http.StatusConflict
	default:                              return http.StatusInternalServerError
	}
}

// useSystemdRun is set at startup based on whether systemd-run is available
// AND dnah-vms.slice is loaded. When true, every CH launch goes through a
// transient per-VM systemd .scope unit inside the dnah-vms.slice cgroup —
// gives us hard MemoryMax, proportional CPUWeight, IOWeight, TasksMax per
// sandbox. When false (dev boxes without systemd, or hosts where the slice
// unit wasn't installed yet) we fall back to direct exec.Command and rely
// on the kernel-default no-isolation behaviour.
//
// See research/noisy-neighbors-and-overcommit.md for the full rationale.
var useSystemdRun bool

func initLaunchMode() {
	if _, err := exec.LookPath("systemd-run"); err != nil {
		log.Printf("[host-agent] systemd-run not in PATH; per-VM cgroup isolation DISABLED")
		return
	}
	out, err := exec.Command("systemctl", "show", "dnah-vms.slice", "--property=LoadState").Output()
	if err != nil || !strings.Contains(string(out), "LoadState=loaded") {
		log.Printf("[host-agent] dnah-vms.slice not loaded; per-VM cgroup isolation DISABLED " +
			"(install infra/systemd/dnah-vms.slice and `systemctl daemon-reload` to enable)")
		return
	}
	useSystemdRun = true
	log.Printf("[host-agent] per-VM cgroup isolation ENABLED (dnah-vms.slice loaded)")
}

// launchCH spawns Cloud Hypervisor for a sandbox. When useSystemdRun is true,
// CH is placed in a per-VM transient .scope inside dnah-vms.slice with
// MemoryMax = ram_mb + 128 MiB (hard cap), CPUWeight = max(cpu*100, 100)
// (proportional fair share), IOWeight = 100 (default), TasksMax = 1024.
//
// cpu / ramMb may be 0 — paths that don't carry the spec (recovery, older
// snapshots) get the slice-level controls only.
func launchCH(sandboxID string, cpu, ramMb int, chArgs []string) *exec.Cmd {
	if !useSystemdRun {
		return exec.Command(chBinary, chArgs...)
	}
	weight := cpu * 100
	if weight < 100 { weight = 100 }
	// systemd-run requires --property=KEY=VAL (the -p form needs an
	// ARG-SEPARATED-BY-SPACE which exec.Command can't express). Using the
	// long form avoids the "Unknown assignment: =CPUWeight=400" error
	// systemd-run was throwing when called with -p=KEY=VAL.
	wrap := []string{
		"--scope", "--quiet", "--collect",
		"--unit=dnah-vm-" + sandboxID,
		"--slice=dnah-vms.slice",
		fmt.Sprintf("--property=CPUWeight=%d", weight),
		"--property=IOWeight=100",
		"--property=TasksMax=1024",
	}
	if ramMb > 0 {
		// 128 MiB slack for virtiofsd + CH overhead. Tuned for kortix-computer
		// (8 GiB guest): seeing ~30-50 MiB CH RSS + ~50 MiB virtiofsd RSS in
		// practice. 128 leaves comfortable margin without making the cap
		// useless. Bump if false-OOMs show up.
		wrap = append(wrap,
			fmt.Sprintf("--property=MemoryHigh=%dM", ramMb+64),
			fmt.Sprintf("--property=MemoryMax=%dM", ramMb+128),
		)
	}
	args := append([]string{}, wrap...)
	args = append(args, "--", chBinary)
	args = append(args, chArgs...)
	return exec.Command("systemd-run", args...)
}

// startVirtiofsd spawns the per-sandbox virtio-fs daemon. The daemon exports
// <jailDir>/share over a unix socket which CH attaches as a virtio-fs device
// (tag=dnah-share). Returns the unix socket path on success. Caller must
// pass --fs tag=dnah-share,socket=<sockPath> to cloud-hypervisor.
//
// --sandbox=none means virtiofsd doesn't chroot/mount-ns; we already have
// the dir locked down at file-mode level. --xattr enables xattr passthrough
// which is needed for git/POSIX semantics. --cache=auto trades a bit of
// per-host RAM for read throughput.
func startVirtiofsd(sandboxID, jailDir string) (*exec.Cmd, string, error) {
	shareDir := filepath.Join(jailDir, "share")
	if err := os.MkdirAll(shareDir, 0o775); err != nil { return nil, "", err }
	sockPath := filepath.Join(jailDir, "virtiofs.sock")
	_ = os.Remove(sockPath)
	cmd := exec.Command("/usr/local/bin/virtiofsd",
		"--socket-path", sockPath,
		"--shared-dir", shareDir,
		"--sandbox", "none",
		"--cache", "auto",
		"--xattr",
		"--posix-acl",
	)
	lg := openLogShared(jailDir, "virtiofsd.log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, "", fmt.Errorf("virtiofsd start: %w", err)
	}
	// Wait up to 2 s for the socket to appear (virtiofsd is fast — usually
	// <50 ms — but a cold-cache musl binary on a loaded host can be slower).
	for tries := 0; tries < 100; tries++ {
		if _, err := os.Stat(sockPath); err == nil {
			_ = os.Chmod(sockPath, 0o660)
			log.Printf("[host-agent] %s virtiofsd ready (pid=%d, share=%s)", sandboxID, cmd.Process.Pid, shareDir)
			return cmd, sockPath, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	return nil, "", fmt.Errorf("virtiofsd socket never appeared at %s", sockPath)
}

func startVM(sandboxID string, cpu, ramMb, gpus int, kernelPath, rootfsPath string, vsockCid uint32, vols []volumeAttach) (string, error) {
	// Defense-in-depth: the control plane picks vsockCid via Math.random and
	// has no per-host collision check. If two new sandboxes ever land on the
	// same host with the same CID, the second CH would either fail to bind
	// or — worse — bind a different vsock device on the same CID and let one
	// guest dial another guest's invm-agent. Reject early if we already
	// track a VM with this CID.
	vmsMu.Lock()
	for existingID, v := range vms {
		if v.vsockCid == vsockCid && existingID != sandboxID {
			vmsMu.Unlock()
			return "", fmt.Errorf("vsock CID %d already in use by %s", vsockCid, existingID)
		}
	}
	vmsMu.Unlock()

	tSV := time.Now()
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, 0755); err != nil { return "", err }
	apiSock := filepath.Join(jailDir, "api.sock")
	overlayPath := filepath.Join(jailDir, "rootfs.ext4")
	// Stale unix sockets from a kill -9'd CH would make the new CH fail
	// with EADDRINUSE before it loads the kernel. Belt-and-braces — same
	// fix that lives in restoreVM. Caught the wave-7 host-loss recovery
	// path; the kill-and-rebuild flow leaves these around.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	// reflink-clone the template rootfs (XFS reflink=1 makes this O(1))
	clone := exec.Command("cp", "--reflink=auto", rootfsPath, overlayPath)
	if out, err := clone.CombinedOutput(); err != nil {
		return "", fmt.Errorf("clone rootfs: %w: %s", err, out)
	}
	log.Printf("[perf] %s cloneRootfs=%dms", sandboxID, time.Since(tSV).Milliseconds())
	tClone := time.Now()

	// Network: allocate IP + create TAP attached to dnah-br0
	ipOct, ip, mac, err := allocIP()
	if err != nil { return "", err }
	tapName := fmt.Sprintf("dnah-tap-%d", vsockCid&0xffff) // fits in 15-char IFNAMSIZ
	if err := setupTAP(tapName, mac); err != nil {
		releaseIP(ipOct); return "", fmt.Errorf("setupTAP: %w", err)
	}
	log.Printf("[perf] %s setupTAP=%dms", sandboxID, time.Since(tClone).Milliseconds())
	tTap := time.Now()

	// Network config passed via custom kernel cmdline tokens — dnah-init parses these.
	netCmdline := fmt.Sprintf("dnah_ip=%s dnah_gw=%s dnah_mask=%d", ip, hostGwIP, netmaskBits)

	// Build cmdline with volume hints so dnah-init can mount each disk
	volCmdline := ""
	for i, v := range vols {
		// volume_N=<mountPath>:<dev>  where dev follows ordering vda(rootfs), vdb, vdc, ...
		devLetter := string('b' + byte(i))
		volCmdline += fmt.Sprintf(" dnah_vol%d=/dev/vd%s:%s", i, devLetter, v.MountPath)
	}

	// User-supplied env vars from the create body — base64-encoded so we don't
	// have to escape & or spaces on the cmdline. dnah-init decodes them into
	// /etc/environment before launching the image's app.
	envCmdline := ""
	if enc := consumePendingEnv(sandboxID); enc != "" {
		envCmdline = " dnah_env=" + enc
	}

	args := []string{
		"--api-socket", apiSock,
		"--kernel", kernelPath,
	}
	// Disks: CH takes ONE --disk flag with multiple space-separated specs.
	// CH maps them to vda, vdb, vdc, ... in order.
	diskArgs := []string{fmt.Sprintf("path=%s,readonly=off,image_type=raw", overlayPath)}
	for _, v := range vols {
		diskArgs = append(diskArgs, fmt.Sprintf("path=%s,readonly=off,image_type=raw", v.BackingPath))
	}
	args = append(args, "--disk")
	args = append(args, diskArgs...)
	// Serial console capture — when DNAH_SERIAL_LOG=1 we keep kernel + early
	// userspace dmesg in <jail>/console.log. Useful for debugging hung first
	// boots on heavy custom templates. Off by default — costs ~30 KB/sandbox.
	serialArg := "off"
	if os.Getenv("DNAH_SERIAL_LOG") == "1" {
		serialArg = "file=" + filepath.Join(jailDir, "console.log")
	}
	// shared=on is REQUIRED when we attach --fs (virtio-fs uses vhost-user
	// which mandates a shared memory backend). Without it CH dies in <30 ms
	// with "VhostUserRequiresSharedMemory" before the guest even runs. We
	// always pass shared=on so the same args work whether virtiofsd starts
	// or not — perf cost is negligible (still THP + KSM-mergeable).
	args = append(args,
		"--cmdline", "console=ttyS0 root=/dev/vda rw init=/sbin/dnah-init "+netCmdline+volCmdline+envCmdline,
		"--cpus", fmt.Sprintf("boot=%d", cpu),
		"--memory", fmt.Sprintf("size=%dM,thp=on,mergeable=on,shared=on", ramMb),
		"--net", fmt.Sprintf("tap=%s,mac=%s", tapName, mac),
		"--serial", serialArg, "--console", "off",
		"--seccomp", "true",
	)
	// Vsock for the control RPC. The host-side unix socket sits next to the
	// CH api.sock; the control plane dials it and speaks the CONNECT <port>\n
	// handshake to reach the in-VM agent on vsock port 18047. This replaces
	// TCP 0.0.0.0:18047 — the agent is no longer reachable from anything on
	// the L2 bridge (`/exec` / `/files` / `/run-code` previously could be
	// hit by anything on dnah-br0).
	vsockSock := filepath.Join(jailDir, "vsock.sock")
	args = append(args, "--vsock", fmt.Sprintf("cid=%d,socket=%s", vsockCid, vsockSock))

	// virtio-fs share. Spawned before CH so the socket exists when CH binds.
	// num_queues=1 keeps the daemon small; queue_size=1024 is the CH default
	// and matches what virtiofsd expects. Tag must match the guest mount.
	vfsdCmd, vfsdSock, vfsdErr := startVirtiofsd(sandboxID, jailDir)
	if vfsdErr != nil {
		// Don't fail the whole spawn — virtio-fs is a feature, not the boot
		// path. Log loudly so it shows up in ch.log review, but continue.
		log.Printf("[host-agent] %s virtiofsd FAILED — sandbox will boot without share: %v", sandboxID, vfsdErr)
	} else {
		args = append(args, "--fs", fmt.Sprintf("tag=dnah-share,socket=%s,num_queues=1,queue_size=1024", vfsdSock))
	}
	// VFIO GPU passthrough: pass `gpus` PCI devices from the host's vfio-pci
	// bound pool (detectGPUs() at register time). CH gets `--device path=/sys/bus/...`.
	if gpus > 0 {
		assigned := claimGPUs(gpus)
		if len(assigned) < gpus {
			releaseGPUs(assigned)
			teardownTAP(tapName); releaseIP(ipOct)
			return "", fmt.Errorf("requested %d GPUs but only %d free", gpus, len(assigned))
		}
		for _, bdf := range assigned {
			args = append(args, "--device", fmt.Sprintf("path=/sys/bus/pci/devices/%s,iommu=on", bdf))
		}
		// Track per-VM so we can release on stopVM (best-effort).
		vmGpuAssignmentsMu.Lock()
		vmGpuAssignments[sandboxID] = assigned
		vmGpuAssignmentsMu.Unlock()
	}
	cmd := launchCH(sandboxID, cpu, ramMb, args)
	chLog := openLogShared(jailDir, "ch.log"); cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		teardownTAP(tapName); releaseIP(ipOct)
		return "", fmt.Errorf("ch start: %w", err)
	}
	log.Printf("[perf] %s chStart=%dms", sandboxID, time.Since(tTap).Milliseconds())

	// Open up the vsock unix socket so the control-plane (running as a
	// different uid than CH) can dial it. CH binds with rwx-by-owner only;
	// without this the control plane gets ECONNREFUSED. Long-term we should
	// scope this to a daytonah group and chmod 660 — chmod 666 is the
	// minimum-viable fix for the security migration.
	go func(sock string) {
		for tries := 0; tries < 100; tries++ {
			if _, err := os.Stat(sock); err == nil {
				_ = os.Chmod(sock, 0o666)
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}(vsockSock)

	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd: cmd, virtiofsdCmd: vfsdCmd,
		jailDir: jailDir, apiSock: apiSock,
		vsockCid: vsockCid, tapName: tapName, ip: ip, mac: mac,
		cpu: cpu, ramMb: ramMb,
	}
	vmsMu.Unlock()

	// Watch for CH death (kill -9, panic, OOM) and publish failed-start so the
	// control plane releases capacity + the user sees the truth on /sandboxes/:id.
	go watchCHExit(sandboxID, cmd)

	log.Printf("[host-agent] sandbox %s started (pid=%d cid=%d ip=%s tap=%s)",
		sandboxID, cmd.Process.Pid, vsockCid, ip, tapName)
	return ip, nil
}

// sweepOrphanCH kills any cloud-hypervisor process whose vmdir isn't tracked in vms[].
// Prevents leaked CH processes (from previous unclean shutdowns) from OOMing the host.
// Called at startup, after recoverRunningVMs has populated vms[].
func sweepOrphanCH() {
	out, err := exec.Command("pgrep", "-af", "cloud-hypervisor").Output()
	if err != nil { return }
	reaped := 0
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || !strings.Contains(line, "/usr/local/bin/cloud-hypervisor") { continue }
		fields := strings.Fields(line)
		pid := fields[0]
		// Pull --api-socket path from cmdline
		var apiSock string
		for i, f := range fields {
			if f == "--api-socket" && i+1 < len(fields) { apiSock = fields[i+1]; break }
		}
		if apiSock == "" { continue }
		// Map socket back to sandboxID: /var/dnah/data/vms/<sandboxID>/api.sock
		parts := strings.Split(apiSock, "/")
		if len(parts) < 2 { continue }
		sandboxID := parts[len(parts)-2]
		vmsMu.Lock(); _, tracked := vms[sandboxID]; vmsMu.Unlock()
		if tracked { continue }
		// Not in DB / not recovered — reap it.
		log.Printf("[host-agent] sweepOrphanCH: killing pid=%s sbx=%s (not tracked)", pid, sandboxID)
		if p, err := strconv.Atoi(pid); err == nil {
			syscall.Kill(p, syscall.SIGKILL)
			reaped++
		}
	}
	if reaped > 0 { log.Printf("[host-agent] sweepOrphanCH reaped %d orphan CH processes", reaped) }
}

// sweepOrphanTaps deletes dnah-* tuntap devices that no live process has open.
//
// Why: setupTAP creates a tuntap before launching CH. If CH fails to start
// (rootfs flock, OOM, bridge cap reached, etc.) the tap leaks. Over hours
// these pile up — we've seen 20k+ orphans on a single host, exhausting the
// 1024-port bridge cap and kernel netdevice memory.
//
// In-use detection: a tuntap fd held by any process exposes its name via
// /proc/<pid>/fdinfo/<fd>'s `iff:` line. Bulletproof against pgrep cmdline
// quirks (e.g. -x silently capping at 15 chars).
//
// Race guard: a freshly-created tap exists for ~200ms before CH opens it.
// Skip taps younger than 60s by checking /sys/class/net/<name> mtime.
func sweepOrphanTaps() {
	inUse := map[string]bool{}
	procs, err := os.ReadDir("/proc")
	if err != nil { return }
	for _, p := range procs {
		if _, err := strconv.Atoi(p.Name()); err != nil { continue }
		fdinfoDir := filepath.Join("/proc", p.Name(), "fdinfo")
		fds, err := os.ReadDir(fdinfoDir)
		if err != nil { continue }
		for _, fd := range fds {
			data, err := os.ReadFile(filepath.Join(fdinfoDir, fd.Name()))
			if err != nil { continue }
			for _, line := range strings.Split(string(data), "\n") {
				if !strings.HasPrefix(line, "iff:") { continue }
				name := strings.TrimSpace(strings.TrimPrefix(line, "iff:"))
				if name != "" { inUse[name] = true }
			}
		}
	}
	out, err := exec.Command("ip", "tuntap", "show").Output()
	if err != nil { log.Printf("[reaper] ip tuntap show: %v", err); return }
	deleted, skippedYoung := 0, 0
	for _, line := range strings.Split(string(out), "\n") {
		colon := strings.IndexByte(line, ':')
		if colon < 0 { continue }
		name := line[:colon]
		if !strings.HasPrefix(name, "dnah-") { continue }
		if inUse[name] { continue }
		if st, err := os.Stat(filepath.Join("/sys/class/net", name)); err == nil {
			if time.Since(st.ModTime()) < 60*time.Second {
				skippedYoung++
				continue
			}
		}
		if err := exec.Command("ip", "tuntap", "del", "mode", "tap", "name", name).Run(); err == nil {
			deleted++
		}
	}
	if deleted > 0 || skippedYoung > 0 {
		log.Printf("[reaper] tuntap sweep: deleted=%d in_use=%d skipped_young=%d", deleted, len(inUse), skippedYoung)
	}
}

// watchCHExit blocks on cmd.Wait() and notifies the control plane when CH exits
// unexpectedly. If the vm has been intentionally removed from `vms` (normal stop /
// delete path), we skip the notification — the deliberate cleanup already handled state.
//
// On unexpected death we MUST also free the per-VM resources that the stopVM /
// stopVMKeepDisk paths would normally release: the TAP device, the IP slot,
// and any VFIO GPUs. Before this code released only the in-memory vms[] entry;
// the actual TAP got swept by sweepOrphanTaps within 5 min, but the IP slot
// (usedIPs map) and the GPU assignments leaked until host-agent restart.
func watchCHExit(sandboxID string, cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil { return }
	_ = cmd.Wait()
	vmsMu.Lock()
	v, stillTracked := vms[sandboxID]
	if stillTracked { delete(vms, sandboxID) }
	vmsMu.Unlock()
	if !stillTracked { return }   // intentional stop/delete already cleaned up
	// VM entry was still tracked → CH died unexpectedly.
	log.Printf("[host-agent] CH for %s died unexpectedly (pid=%d) → publishing failed-start + releasing resources", sandboxID, cmd.Process.Pid)

	// Mirror stopVM's cleanup so TAP, IP slot, and GPUs return to the pool
	// even though this wasn't a deliberate stop.
	if v != nil {
		killVirtiofsd(v.virtiofsdCmd)
		if v.tapName != "" { teardownTAP(v.tapName) }
		if v.ip != "" {
			var hi, lo int
			if n, _ := fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); n == 2 {
				releaseIP((hi << 8) | lo)
			}
		}
		vmGpuAssignmentsMu.Lock()
		if bdfs, ok := vmGpuAssignments[sandboxID]; ok {
			releaseGPUs(bdfs)
			delete(vmGpuAssignments, sandboxID)
		}
		vmGpuAssignmentsMu.Unlock()
	}

	// Best-effort capacity release notification via the commands/complete endpoint.
	// We don't have a commandId to attribute it to, so use a synthetic one. The
	// control plane releases capacity when sandboxStateUpdate.state == 'failed-start'.
	body := map[string]any{
		"commandId":   fmt.Sprintf("synthetic-death-%s", sandboxID),
		"status":      "failed",
		"errorMessage": "CH process exited unexpectedly",
		"sandboxStateUpdate": map[string]any{
			"sandboxId":    sandboxID,
			"state":        "failed-start",
			"errorMessage": "host-agent: CH process exited",
		},
	}
	_ = postJSON(fmt.Sprintf("/internal/hosts/%s/commands/complete", hostID), body, nil)
}

// createVolume allocates a sparse ext4 file at /var/dnah/data/volumes/<id>.ext4.
// Returns its full path.
func createVolume(volumeID string, sizeGb int) (string, error) {
	dir := filepath.Join(dataRoot, "volumes")
	if err := os.MkdirAll(dir, 0755); err != nil { return "", err }
	path := filepath.Join(dir, volumeID+".ext4")
	// truncate (sparse) — only consumes actual bytes written
	if out, err := exec.Command("truncate", "-s", fmt.Sprintf("%dG", sizeGb), path).CombinedOutput(); err != nil {
		return "", fmt.Errorf("truncate: %w: %s", err, out)
	}
	if out, err := exec.Command("mkfs.ext4", "-F", "-L", "dnah-vol", path).CombinedOutput(); err != nil {
		return "", fmt.Errorf("mkfs.ext4: %w: %s", err, out)
	}
	log.Printf("[host-agent] volume %s allocated at %s (%d GB sparse)", volumeID, path, sizeGb)
	return path, nil
}

// listGuestVdaLetters returns the virtio-block disk names the GUEST KERNEL
// knows about, sourced from /sys/class/block/ (NOT /dev). dnah-base is a
// minimal busybox image without udev / mdev running, so the kernel registers
// vdb on hotplug but no /dev node ever appears unless we create it ourselves.
// /sys is always populated.
func listGuestVdaLetters(sandboxID string) (map[string]bool, error) {
	res, err := guestExec(sandboxID, []string{"sh", "-c", "ls /sys/class/block/ 2>/dev/null | grep -E '^vd[a-z]+$'"}, 5*time.Second)
	if err != nil { return nil, fmt.Errorf("guestExec ls /sys/class/block: %w", err) }
	m := res.(map[string]any)
	out, _ := m["stdout"].(string)
	letters := make(map[string]bool)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		line = strings.TrimSpace(line)
		if line != "" { letters[line] = true }
	}
	return letters, nil
}

// attachVolume hot-adds a disk to a running VM via ch-remote add-disk and
// mounts it inside the guest. The CH virtio-blk hot-add doesn't tell us
// which /dev/vd? the new device gets, so we diff the listing before/after.
// Returns the assigned guest device path (e.g. /dev/vdb).
func attachVolume(sandboxID, volumeID, backingPath, mountPath string) (string, error) {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok || v.apiSock == "" { return "", fmt.Errorf("sandbox %s not running on this host", sandboxID) }
	if _, err := os.Stat(backingPath); err != nil { return "", fmt.Errorf("backing path %s: %w", backingPath, err) }

	// 1. Snapshot existing /dev/vd? letters in the guest.
	before, err := listGuestVdaLetters(sandboxID)
	if err != nil { return "", err }

	// 2. ch-remote add-disk. CH spec: --disk path=...,readonly=off,id=...
	// id is opaque to CH but we use it to locate the device on detach.
	// `direct=on` is tempting (avoids the host page cache so guest writes
	// reach the backing file synchronously) but is incompatible with
	// busybox's superblock write — the guest's buffer alignment under
	// O_DIRECT trips ext4's first sb update with EIO. Without direct=on
	// CH falls back to writeback through the host page cache, which IS
	// flushed by the guest's virtio FLUSH command and our explicit host
	// fsync on detach.
	chId := "vol_" + volumeID
	// image_type=raw is required: CH 51.1's auto-detection on add-disk
	// chooses qcow2 by default for sparse files like our truncated ext4
	// images, which then causes "I/O error sector 0" on the first write
	// (qcow2 driver doesn't recognise the raw ext4 superblock as a valid
	// L1 table, so the write to sector 0 hits an invalid offset path).
	// Cold-boot --disk specifies image_type=raw too — same fix.
	addArgs := fmt.Sprintf("path=%s,readonly=off,image_type=raw,id=%s", backingPath, chId)
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "add-disk", addArgs).CombinedOutput(); err != nil {
		return "", fmt.Errorf("ch add-disk: %w: %s", err, out)
	}

	// 3. Diff to find the new letter. Poll briefly — virtio device probe in
	// the guest is async and can lag the ch-remote return by 100-300 ms.
	var newDev string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		after, err := listGuestVdaLetters(sandboxID)
		if err == nil {
			for k := range after {
				if !before[k] { newDev = "/dev/" + k; break }
			}
			if newDev != "" { break }
		}
		time.Sleep(100 * time.Millisecond)
	}
	if newDev == "" {
		// Roll back the ch-remote add so the next attach attempt isn't shadowed.
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest never surfaced new /dev/vd? after add-disk (probe timeout)")
	}

	// 4. Create the /dev node (busybox/dnah-base has no udev → /sys sees
	// the device but /dev/vd? never appears), wait for non-zero size, then
	// mount. The mknod uses the major/minor the guest kernel exposes via
	// /sys/class/block/<dev>/dev (formatted "MAJOR:MINOR"). Without this,
	// `mount /dev/vdb …` opens nothing → mount(2) returns EINVAL → the
	// EXT4 superblock probe never even runs.
	devName := strings.TrimPrefix(newDev, "/dev/")
	prepScript := fmt.Sprintf(`set -e
SYS=/sys/class/block/%s
[ -d "$SYS" ] || { echo "no $SYS in guest"; exit 11; }
# Wait up to 3s for the size attribute to populate (virtio config handshake).
for i in $(seq 1 30); do
  sz=$(cat $SYS/size 2>/dev/null || true)
  [ -n "$sz" ] && [ "$sz" != "0" ] && break
  sleep 0.1
done
[ "$sz" = "0" -o -z "$sz" ] && { echo "size still zero"; exit 12; }
# mknod the /dev node from MAJOR:MINOR; -f so reattach is idempotent.
DEVPAIR=$(cat $SYS/dev)   # "MAJOR:MINOR"
MAJ=${DEVPAIR%%:*}; MIN=${DEVPAIR##*:}
[ -e %q ] || mknod %q b "$MAJ" "$MIN"
`, devName, newDev, newDev)
	res, err := guestExec(sandboxID, []string{"sh", "-c", prepScript}, 10*time.Second)
	if err != nil {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest dev-prep: %w", err)
	}
	rm0 := res.(map[string]any)
	if ec := exitCodeOf(rm0); ec != 0 {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest dev-prep failed (exit=%d): %s", ec, asString(rm0["stderr"]))
	}

	mountScript := fmt.Sprintf("mkdir -p %q && mount %s %q", mountPath, newDev, mountPath)
	res, err = guestExec(sandboxID, []string{"sh", "-c", mountScript}, 10*time.Second)
	if err != nil {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest mount: %w", err)
	}
	rm := res.(map[string]any)
	// Use the helper — guestResp.ExitCode is `int` and `rm["exit_code"]`
	// stays int through the map[string]any. Asserting `.(float64)` here used
	// to silently match the zero value and report "mount succeeded" even when
	// the mount actually failed with rc=255 (busybox can't read the
	// superblock when the device size is still 0).
	if ec := exitCodeOf(rm); ec != 0 {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest mount failed (exit=%d): stdout=%q stderr=%q", ec, asString(rm["stdout"]), asString(rm["stderr"]))
	}
	log.Printf("[host-agent] volume %s attached to %s as %s -> %s", volumeID, sandboxID, newDev, mountPath)
	return newDev, nil
}

// exitCodeOf coerces guestExec's exit_code (always present in the response
// map) to int regardless of whether the JSON decoder put it in as int or
// float64. The original code used `.(float64)` which silently returned 0
// for an int value, masking real exec failures.
func exitCodeOf(rm map[string]any) int {
	switch v := rm["exit_code"].(type) {
	case int:     return v
	case int64:   return int(v)
	case float64: return int(v)
	default:      return 0
	}
}
func asString(v any) string {
	if s, ok := v.(string); ok { return s }
	return ""
}

func detachVolume(sandboxID, volumeID, mountPath, devicePath string) error {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok || v.apiSock == "" { return fmt.Errorf("sandbox %s not running on this host", sandboxID) }

	// 1. Flush dirty pages, then real umount. Lazy umount is tempting because
	// a normal umount fails if a process has files open on the mount — but
	// lazy lets ch-remote remove-device disconnect the virtio block device
	// while the kernel still has pages buffered against it, silently
	// dropping the user's writes. Pattern: blocking sync (-d to issue device-
	// level FLUSH so virtio passes it to CH), normal umount, then ANOTHER
	// sync so anything ext4-journal-related makes it through.
	flushScript := fmt.Sprintf(`set +e
# global sync — flushes ALL dirty pages on all mounted filesystems incl. ours
sync
# umount — succeeds when no fd is open on the mount
out=$(umount %q 2>&1); rc=$?
if [ $rc -ne 0 ]; then
  # Busy. Force lazy umount + double sync. lsof would tell us who, but
  # busybox in dnah-base doesn't ship it.
  sync; sync
  out2=$(umount -l %q 2>&1); rc=$?
  echo "umount-fallback rc=$rc out=$out2 first=$out" >&2
fi
sync; sync
true
`, mountPath, mountPath)
	if r, err := guestExec(sandboxID, []string{"sh", "-c", flushScript}, 15*time.Second); err != nil {
		log.Printf("[host-agent] guest umount warn: %v (proceeding to remove-device)", err)
	} else if rm, ok := r.(map[string]any); ok {
		if se, _ := rm["stderr"].(string); se != "" {
			log.Printf("[host-agent] guest umount stderr: %s", strings.TrimSpace(se))
		}
	}

	// 2. ch-remote remove-device by id (the id we set on add-disk).
	chId := "vol_" + volumeID
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).CombinedOutput(); err != nil {
		return fmt.Errorf("ch remove-device: %w: %s", err, out)
	}
	// 3. Host-side fsync the backing file. Even after guest umount + CH
	// remove-device, the host kernel can hold dirty pages on the backing
	// ext4 file (CH writes through the host page cache). Without this
	// fsync, re-attaching to a DIFFERENT sandbox sees a stale view —
	// verified: write X, detach, re-attach to sbx2, file gone. fsync
	// pushes those pages to disk so the next reader (any sandbox or
	// re-mount) sees the same bytes.
	backing := filepath.Join(dataRoot, "volumes", volumeID+".ext4")
	if f, err := os.OpenFile(backing, os.O_RDWR, 0); err == nil {
		_ = f.Sync()
		f.Close()
	}
	log.Printf("[host-agent] volume %s detached from %s", volumeID, sandboxID)
	return nil
}

// snapshotVM pauses the VM, takes a CH snapshot directory, then resumes it.
// v1: snapshots stay on local disk under /var/dnah/data/snapshots/<sandboxID>/<snapshotID>/.
// v2: chunk + upload to object storage for cross-host portability.

// redactSecrets best-effort masks credentials that podman / docker / git
// commonly print into build logs. The logs end up in the templates table
// and are returned by GET /v1/templates — leaking a registry token there
// would expose it to anyone who can list templates. Patterns covered:
//   - HTTP basic-auth in URLs (https://user:pass@host)
//   - Authorization: Bearer <token> headers
//   - DOCKER_AUTH=...
//   - aws_secret_access_key=... / AWS_SECRET_*=...
//   - git push using https://<token>@github.com/...
// Always run on the build output before persisting OR logging.
var redactionPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(://[^:/\s]+):[^@\s]+@`),                        // url userinfo
	regexp.MustCompile(`(?i)(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._\-+/=]+`),
	regexp.MustCompile(`(?i)(authorization\s*[:=]\s*basic\s+)[A-Za-z0-9+/=]+`),
	regexp.MustCompile(`(?i)(docker_auth\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`(?i)(aws_secret_access_key\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`(?i)(api[_-]?key\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`(?i)(password\s*[:=]\s*)[^\s"']+`),
	regexp.MustCompile(`gh[opsu]_[A-Za-z0-9]{30,}`),                         // GitHub PATs
	regexp.MustCompile(`xox[abp]-[A-Za-z0-9-]{20,}`),                        // Slack tokens
}

func redactSecrets(s string) string {
	for _, re := range redactionPatterns {
		// Two shapes: capture-group prefix to keep, or no group (full match) → replace whole.
		if re.NumSubexp() > 0 {
			s = re.ReplaceAllString(s, "${1}<REDACTED>")
		} else {
			s = re.ReplaceAllString(s, "<REDACTED>")
		}
	}
	return s
}

// buildTemplateFromImage runs infra/scripts/template-from-docker.sh to materialise
// a Docker/OCI image into a microVM rootfs. Streams output back as buildLogs so the
// admin panel can show progress. Best-effort path resolution — falls back to a
// well-known location if INFRA_DIR isn't exported.
func buildTemplateFromImage(templateID, templateName, image, entrypoint string, sizeMb int, rootfsPath string) (string, error) {
	scriptCandidates := []string{
		os.Getenv("DNAH_TEMPLATE_BUILDER"),
		"/home/ubuntu/daytonah/infra/scripts/template-from-docker.sh",
		"/opt/daytonah/infra/scripts/template-from-docker.sh",
	}
	var script string
	for _, p := range scriptCandidates {
		if p == "" { continue }
		if _, err := os.Stat(p); err == nil { script = p; break }
	}
	if script == "" {
		return "", fmt.Errorf("template-from-docker.sh not found (set DNAH_TEMPLATE_BUILDER)")
	}
	// Invoke via `bash <script>` so we don't depend on a +x bit. Also wrap with
	// sudo if we aren't root — Cloud Hypervisor + podman + chroot all need privs.
	args := []string{"bash", script, image, templateName, "--size-mb", strconv.Itoa(sizeMb)}
	if entrypoint != "" {
		args = append(args, "--entrypoint", entrypoint)
	}
	if os.Geteuid() != 0 {
		args = append([]string{"sudo"}, args...)
	}
	log.Printf("[host-agent] template-build: %s template=%s image=%s", script, templateName, image)
	cmd := exec.Command(args[0], args[1:]...)
	// INVM_AGENT path is normally root-only (/var/dnah/data/builds/...). Forward
	// the env var so the script picks up a custom location if set.
	cmd.Env = append(os.Environ(), "INVM_AGENT="+os.Getenv("INVM_AGENT"))
	out, err := cmd.CombinedOutput()
	logs := redactSecrets(string(out))
	// Trim to last ~32 KiB so the row insertion in Postgres doesn't fight a giant JSON payload.
	if len(logs) > 32*1024 {
		logs = "…(truncated)…\n" + logs[len(logs)-32*1024:]
	}
	if err != nil {
		return logs, fmt.Errorf("template build failed: %w", err)
	}
	// Verify the rootfs got written to the expected place.
	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("build claimed success but rootfs missing at %s: %w", rootfsPath, statErr)
	}
	log.Printf("[host-agent] template-build done: %s", templateName)
	return logs, nil
}

// buildTemplateFromSpec writes a Dockerfile from a declarative step list, runs
// `podman build`, then hands the resulting local image to template-from-docker.sh
// (with --skip-pull so it uses our just-built tag instead of trying to pull).
//
// Step ops: env / workdir / user / run / pip / npm / apt / copy.
// Anything unknown is silently skipped — callers should send valid ops.
func buildTemplateFromSpec(templateID, name, baseImage string, steps []map[string]any, entrypoint string, sizeMb int, rootfsPath string) (string, error) {
	work, err := os.MkdirTemp("", "dnah-build-*")
	if err != nil { return "", err }
	defer os.RemoveAll(work)

	var df strings.Builder
	df.WriteString("FROM " + baseImage + "\n")
	for i, st := range steps {
		op, _ := st["op"].(string)
		switch op {
		case "env":
			df.WriteString(fmt.Sprintf("ENV %s=%q\n", str(st["key"]), str(st["value"])))
		case "workdir":
			df.WriteString("WORKDIR " + str(st["path"]) + "\n")
		case "user":
			df.WriteString("USER " + str(st["user"]) + "\n")
		case "run":
			df.WriteString("RUN " + str(st["cmd"]) + "\n")
		case "pip":
			pkgs := asStringSlice(st["packages"])
			if len(pkgs) > 0 {
				df.WriteString("RUN pip install --no-cache-dir " + shellArgs(pkgs) + "\n")
			}
		case "npm":
			pkgs := asStringSlice(st["packages"])
			if len(pkgs) > 0 {
				df.WriteString("RUN npm install -g " + shellArgs(pkgs) + "\n")
			}
		case "apt":
			pkgs := asStringSlice(st["packages"])
			if len(pkgs) > 0 {
				df.WriteString("RUN apt-get update && apt-get install -y --no-install-recommends " +
					shellArgs(pkgs) + " && rm -rf /var/lib/apt/lists/*\n")
			}
		case "copy":
			b64, _ := st["content_b64"].(string)
			dst    := str(st["dst"])
			if b64 == "" || dst == "" { continue }
			raw, err := base64.StdEncoding.DecodeString(b64)
			if err != nil { return df.String(), fmt.Errorf("step %d copy: bad base64: %w", i, err) }
			fname := fmt.Sprintf("inline-%d", i)
			if err := os.WriteFile(filepath.Join(work, fname), raw, 0644); err != nil { return df.String(), err }
			df.WriteString(fmt.Sprintf("COPY %s %s\n", fname, dst))
			if mode, ok := st["mode"].(string); ok && mode != "" {
				df.WriteString(fmt.Sprintf("RUN chmod %s %s\n", mode, dst))
			}
		}
	}
	if entrypoint != "" {
		df.WriteString("CMD [\"sh\", \"-c\", " + jsonStr(entrypoint) + "]\n")
	}

	dockerfile := df.String()
	if err := os.WriteFile(filepath.Join(work, "Dockerfile"), []byte(dockerfile), 0644); err != nil {
		return dockerfile, err
	}

	localTag := "dnah-build/" + name + ":" + ulidShort()
	log.Printf("[host-agent] spec-build: podman build -t %s (workdir %s)", localTag, work)
	args := []string{"podman", "build", "-t", localTag, "--no-cache=false", work}
	if os.Geteuid() != 0 { args = append([]string{"sudo"}, args...) }
	bcmd := exec.Command(args[0], args[1:]...)
	bout, berr := bcmd.CombinedOutput()
	logs := redactSecrets(dockerfile + "\n\n---- podman build ----\n" + string(bout))
	if berr != nil {
		if len(logs) > 32*1024 { logs = logs[len(logs)-32*1024:] }
		return logs, fmt.Errorf("podman build: %w", berr)
	}

	// Hand off to template-from-docker.sh. Re-uses every code path: extract,
	// inject invm-agent, mkfs.ext4, install at rootfsPath.
	scriptCandidates := []string{
		os.Getenv("DNAH_TEMPLATE_BUILDER"),
		"/home/ubuntu/daytonah/infra/scripts/template-from-docker.sh",
	}
	var script string
	for _, p := range scriptCandidates { if p == "" { continue }; if _, err := os.Stat(p); err == nil { script = p; break } }
	if script == "" { return logs, fmt.Errorf("template-from-docker.sh not found") }
	sargs := []string{"bash", script, localTag, name, "--size-mb", strconv.Itoa(sizeMb), "--skip-pull"}
	if entrypoint != "" { sargs = append(sargs, "--entrypoint", entrypoint) }
	if os.Geteuid() != 0 { sargs = append([]string{"sudo"}, sargs...) }
	scmd := exec.Command(sargs[0], sargs[1:]...)
	scmd.Env = append(os.Environ(), "INVM_AGENT="+os.Getenv("INVM_AGENT"))
	sout, serr := scmd.CombinedOutput()
	logs += "\n---- template-from-docker.sh ----\n" + redactSecrets(string(sout))
	if len(logs) > 32*1024 { logs = "…(truncated)…\n" + logs[len(logs)-32*1024:] }
	if serr != nil { return logs, fmt.Errorf("rootfs build: %w", serr) }

	if _, statErr := os.Stat(rootfsPath); statErr != nil {
		return logs, fmt.Errorf("rootfs missing at %s: %w", rootfsPath, statErr)
	}
	return logs, nil
}

func str(v any) string { s, _ := v.(string); return s }
func asStringSlice(v any) []string {
	out := []string{}
	if arr, ok := v.([]any); ok {
		for _, x := range arr { if s, ok := x.(string); ok { out = append(out, s) } }
	}
	return out
}
func shellArgs(args []string) string {
	out := ""
	for i, a := range args {
		if i > 0 { out += " " }
		out += "'" + strings.ReplaceAll(a, "'", "'\\''") + "'"
	}
	return out
}
func jsonStr(s string) string {
	b, _ := json.Marshal(s); return string(b)
}
func ulidShort() string {
	return fmt.Sprintf("%d", time.Now().UnixNano()%1_000_000_000)
}

func snapshotVM(sandboxID, snapshotID string, scrubEnv []string, clearTmp, clearSSHKeys bool) (any, error) {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok { return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID) }

	snapDir := filepath.Join(dataRoot, "snapshots", sandboxID, snapshotID)
	if err := os.MkdirAll(snapDir, 0755); err != nil { return nil, err }

	start := time.Now()
	// 0. Optional pre-pause secret scrub. Runs in the guest before we pause so
	//    the scrubbed state lands in the memory image too — leaving secrets in
	//    cleared dentries would still surface in the dumped /etc/environment
	//    inode if we did this after pause.
	if clearTmp || clearSSHKeys || len(scrubEnv) > 0 {
		body := map[string]any{"op": "prep_snapshot"}
		if clearTmp { body["clear_tmp"] = true }
		if clearSSHKeys { body["clear_ssh_keys"] = true }
		if len(scrubEnv) > 0 { body["scrub_env"] = scrubEnv }
		_ = guestSendRaw(sandboxID, body, 5*time.Second)
	}
	// 1. Pause
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); err != nil {
		return nil, fmt.Errorf("pause: %w: %s", err, out)
	}
	// 2. Snapshot
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "snapshot", "file://"+snapDir).CombinedOutput(); err != nil {
		exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").Run() // best-effort resume
		return nil, fmt.Errorf("snapshot: %w: %s", err, out)
	}
	// 3. Resume
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").CombinedOutput(); err != nil {
		return nil, fmt.Errorf("resume after snapshot: %w: %s", err, out)
	}
	// Compute snapshot size + a sha256 over its bytes (config.json || state.json
	// || memory-ranges, in lexical order so the hash is reproducible). The CP
	// signs (sandbox_id, snapshot_id, manifest_hash, size, ts) with Ed25519 so
	// /restore can reject a tampered or DB-forged snapshot before booting it.
	var size int64
	hasher := sha256.New()
	var paths []string
	filepath.Walk(snapDir, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() { paths = append(paths, p); size += info.Size() }
		return nil
	})
	sort.Strings(paths)
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil { return nil, fmt.Errorf("manifest hash open %s: %w", p, err) }
		// Domain-separate per-file: write the basename + 0-byte before the bytes
		// so two files with identical content but different names hash differently.
		hasher.Write([]byte(filepath.Base(p)))
		hasher.Write([]byte{0})
		if _, err := io.Copy(hasher, f); err != nil { f.Close(); return nil, fmt.Errorf("manifest hash read %s: %w", p, err) }
		f.Close()
	}
	manifestHash := hex.EncodeToString(hasher.Sum(nil))
	took := time.Since(start)
	log.Printf("[host-agent] sandbox %s snapshot %s done in %s (size=%d hash=%s)", sandboxID, snapshotID, took, size, manifestHash[:16])
	return map[string]any{"path": snapDir, "sizeBytes": size, "tookMs": took.Milliseconds(), "manifestHash": manifestHash}, nil
}

// restoreVM stops any current VM for sandboxID, then starts a fresh CH from the snapshot.
// If clone=true, snapshot belongs to sourceSandboxID — we read from there but write into our own jail.
//
// CH 51 quirks (verified in vivo):
//   - --kernel REQUIRED even with --restore
//   - VM comes up Running (not Paused) — DO NOT call resume
//   - --net/--vsock overrides ADD a NEW device on top of the restored one (causing 2 vsocks)
//   - Best path: pass ONLY --kernel --restore --seccomp; let snapshot's config restore.
//   - Pre-conditions before restore:
//       1) The snapshot's disk path must exist (we re-create it under the same path)
//       2) The TAP from the snapshot's net config must exist (we re-create with same name+MAC)
//   - For SAME-sandbox restore, the snapshot's paths are exactly what we'd use anyway.
//   - For clone (different sandbox id), this approach won't work — needs separate handling.
func restoreVM(sandboxID, snapshotID string, vsockCid uint32, clone bool, sourceSandboxID, kernelPath, rootfsPath string) (string, error) {
	stopVM(sandboxID) // safe even if not running

	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, 0755); err != nil { return "", err }
	apiSock := filepath.Join(jailDir, "api.sock")
	// Stale unix sockets from a previously-killed CH would make the new CH
	// fail with EADDRINUSE before it even gets to load the snapshot. Caught
	// us in wave 7's host-loss recovery test — kill -9 on CH leaves
	// api.sock + vsock.sock on disk; the next bind has to start from a
	// clean slate.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	srcSandbox := sandboxID
	if clone { srcSandbox = sourceSandboxID }
	snapDir := filepath.Join(dataRoot, "snapshots", srcSandbox, snapshotID)

	// Read the snapshot's config so we can re-create matching pre-conditions
	cfgBytes, err := os.ReadFile(filepath.Join(snapDir, "config.json"))
	if err != nil { return "", fmt.Errorf("read snapshot config: %w", err) }
	var cfg struct {
		Disks  []struct{ Path string `json:"path"` } `json:"disks"`
		Net    []struct{ Tap, Mac string }           `json:"net"`
		Cpus   struct{ BootVcpus int `json:"boot_vcpus"` } `json:"cpus"`
		Memory struct{ Size int64 `json:"size"` }     `json:"memory"`
	}
	_ = json.Unmarshal(cfgBytes, &cfg)
	// Cpu + RAM extracted from the snapshot config drive per-VM cgroup caps
	// when we launch CH. CH config.json's memory.size is BYTES.
	snapCpu := cfg.Cpus.BootVcpus
	snapRamMb := int(cfg.Memory.Size / 1024 / 1024)

	// Fork/clone path needs a UNIQUE TAP/MAC/IP per clone — otherwise parallel
	// forks of the same parent collide on the host bridge and only the first
	// clone's vsock.sock works. The warm-pool restoreClone() path does this
	// right; this branch lifts the same logic so the public /fork API works
	// for arbitrary parallelism.
	var tapName, mac, ip string
	var ipOct int
	var oldMac string
	if clone {
		if len(cfg.Net) > 0 { oldMac = cfg.Net[0].Mac }
		var newIP, newMac string
		ipOct, newIP, newMac, err = allocIP()
		if err != nil { return "", fmt.Errorf("clone allocIP: %w", err) }
		tapName = fmt.Sprintf("dnah-fork-%d", ipOct)
		mac = newMac
		ip = newIP
		if err := setupTAP(tapName, mac); err != nil {
			releaseIP(ipOct)
			return "", fmt.Errorf("clone setupTAP: %w", err)
		}
		// 1) reflink the parent rootfs (CoW — instant on XFS reflink=1)
		cloneRootfs := filepath.Join(jailDir, "rootfs.ext4")
		if out, err := exec.Command("cp", "--reflink=auto", rootfsPath, cloneRootfs).CombinedOutput(); err != nil {
			teardownTAP(tapName); releaseIP(ipOct)
			return "", fmt.Errorf("clone rootfs: %w: %s", err, out)
		}
		// 2) build a clone-specific snap dir with patched config.json. memory-ranges
		//    and state.json are symlinked to the parent so KSM gets to dedupe across
		//    every clone of the same parent — same trick the warm pool uses.
		cloneSnapDir := filepath.Join(jailDir, "snap")
		if err := os.MkdirAll(cloneSnapDir, 0755); err != nil {
			teardownTAP(tapName); releaseIP(ipOct)
			return "", err
		}
		patched, err := patchSnapshotConfig(cfgBytes, oldMac, mac, tapName, cloneRootfs, filepath.Join(jailDir, "vsock.sock"), filepath.Join(jailDir, "virtiofs.sock"))
		if err != nil {
			teardownTAP(tapName); releaseIP(ipOct)
			return "", fmt.Errorf("patch config: %w", err)
		}
		if err := os.WriteFile(filepath.Join(cloneSnapDir, "config.json"), patched, 0644); err != nil {
			teardownTAP(tapName); releaseIP(ipOct)
			return "", err
		}
		for _, f := range []string{"state.json", "memory-ranges"} {
			_ = os.Remove(filepath.Join(cloneSnapDir, f))
			if err := os.Symlink(filepath.Join(snapDir, f), filepath.Join(cloneSnapDir, f)); err != nil {
				teardownTAP(tapName); releaseIP(ipOct)
				return "", fmt.Errorf("symlink %s: %w", f, err)
			}
		}
		// Redirect CH at our patched dir, not the parent's.
		snapDir = cloneSnapDir
	} else {
		// Non-clone restore: re-create the disk + TAP exactly as the snapshot
		// had them. AND patch the config (same way clones do) so CH actually
		// honors the snapshot's vsock/net/disk devices instead of ignoring
		// them when --kernel is passed. The previous "non-clone keeps
		// --kernel" path made CH come up with the default 512 MB config and
		// no vsock device, so the in-VM agent was never reachable post-
		// restore — every /v1/sandboxes/:id/restore failed with "in-VM agent
		// didn't respond within 1m30s" until the sandbox flipped to
		// failed-start. Now: write a patched config.json into a per-sandbox
		// snap dir, point CH at that, drop --kernel + --net.
		if len(cfg.Disks) > 0 {
			dst := cfg.Disks[0].Path
			if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil { return "", err }
			if out, err := exec.Command("cp", "--reflink=auto", rootfsPath, dst).CombinedOutput(); err != nil {
				return "", fmt.Errorf("clone rootfs to %s: %w: %s", dst, err, out)
			}
		}
		if len(cfg.Net) > 0 {
			tapName, mac = cfg.Net[0].Tap, cfg.Net[0].Mac
			teardownTAP(tapName)
			if err := setupTAP(tapName, mac); err != nil {
				return "", fmt.Errorf("setupTAP %s: %w", tapName, err)
			}
			var hi, lo int
			fmt.Sscanf(mac[len(mac)-5:len(mac)-3], "%x", &hi)
			fmt.Sscanf(mac[len(mac)-2:], "%x", &lo)
			ip = fmt.Sprintf("10.42.%d.%d", hi, lo)
			ipOct = (hi << 8) | lo
			ipMu.Lock()
			collided := usedIPs[ipOct]
			usedIPs[ipOct] = true
			ipMu.Unlock()
			if collided {
				teardownTAP(tapName)
				return "", fmt.Errorf("ip collision: %s already in use on this host (bridge would conflict)", ip)
			}
		}
		// Build a patched per-sandbox snap dir mirroring the clone-path layout.
		patchSnapDir := filepath.Join(jailDir, "snap")
		if err := os.MkdirAll(patchSnapDir, 0755); err != nil { return "", err }
		var diskDst string
		if len(cfg.Disks) > 0 { diskDst = cfg.Disks[0].Path }
		patched, err := patchSnapshotConfig(cfgBytes, mac, mac, tapName, diskDst, filepath.Join(jailDir, "vsock.sock"), filepath.Join(jailDir, "virtiofs.sock"))
		if err != nil { return "", fmt.Errorf("patch restore config: %w", err) }
		if err := os.WriteFile(filepath.Join(patchSnapDir, "config.json"), patched, 0644); err != nil {
			return "", err
		}
		for _, f := range []string{"state.json", "memory-ranges"} {
			_ = os.Remove(filepath.Join(patchSnapDir, f))
			if err := os.Symlink(filepath.Join(snapDir, f), filepath.Join(patchSnapDir, f)); err != nil {
				return "", fmt.Errorf("symlink %s: %w", f, err)
			}
		}
		snapDir = patchSnapDir
	}

	// Start virtio-fs daemon at the per-jail socket before CH restore — the
	// patched snapshot config (above) points fs[*].socket at this clone's
	// socket; CH connects during restore and dies if the daemon isn't
	// listening. Same race we hit in restoreClone(). Best-effort: skip if
	// the snapshot doesn't have --fs in its config (older builds).
	if _, _, vfsdErr := startVirtiofsd(sandboxID, jailDir); vfsdErr != nil {
		log.Printf("[host-agent] %s snapshot-restore virtiofsd start failed (proceeding without fs): %v", sandboxID, vfsdErr)
	}

	// CH 51's --restore loads kernel/memory/disks/net/vsock from the snapshot's
	// config.json. Both clone AND non-clone paths now use a patched config
	// (vsock socket + serial backend + tap/mac), so DON'T pass --kernel /
	// --net here — those flags make CH silently fall back to its built-in
	// defaults and ignore the saved devices (vsock vanishes; in-VM agent
	// becomes unreachable; sandbox flips to failed-start after 1m30s).
	args := []string{
		"--api-socket", apiSock,
		"--restore", fmt.Sprintf("source_url=file://%s", snapDir),
		"--seccomp", "true",
	}
	_ = vsockCid
	cmd := launchCH(sandboxID, snapCpu, snapRamMb, args)
	chLog := openLogShared(jailDir, "ch.log"); cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		if tapName != "" { teardownTAP(tapName); releaseIP(ipOct) }
		return "", fmt.Errorf("ch restore start: %w", err)
	}

	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd: cmd, jailDir: jailDir, apiSock: apiSock,
		vsockCid: vsockCid, tapName: tapName, ip: ip, mac: mac,
		cpu: snapCpu, ramMb: snapRamMb,
	}
	vmsMu.Unlock()
	go watchCHExit(sandboxID, cmd)

	// Wait for apiSock so we can talk to CH.
	for i := 0; i < 200; i++ {
		if _, err := os.Stat(apiSock); err == nil { break }
		time.Sleep(2 * time.Millisecond)
	}

	// ─── critical section for clones ───
	// Per restoreClone()'s design: the brief window where the guest is alive
	// at the source's IP MUST be serialized across all clones of the same
	// source — otherwise N clones come up at the same IP simultaneously and
	// the bridge can't disambiguate. Acquire the per-source mutex BEFORE
	// resume so only one clone is running-at-old-ip at a time.
	if clone {
		mu, release := snapTemplateLock("fork:" + srcSandbox)
		mu.Lock()
		defer release()  // unlock + reap the per-source map entry
	}

	// CH 51 restore comes up Paused. Resume explicitly.
	if out, err := exec.Command("ch-remote", "--api-socket", apiSock, "resume").CombinedOutput(); err != nil {
		if !strings.Contains(string(out), "VM is not Paused") && !strings.Contains(string(out), "Running") {
			log.Printf("[host-agent] restoreVM resume warn for %s: %s", sandboxID, out)
		}
	}

	if clone {
		// Ask invm-agent to flip its eth0 to the new IP. Retry while the
		// in-VM agent comes back from the snapshot image (vsock listener
		// races CH's vsock device probe). doReconfigureNet replies BEFORE
		// applying so the connection survives the addr flush.
		var rcfgErr error
		for i := 0; i < 50; i++ {
			rcfgErr = guestSendRaw(sandboxID, map[string]any{
				"op": "reconfigure_net", "ip": ip, "mask": 16, "gateway": "10.42.0.1",
			}, 1*time.Second)
			if rcfgErr == nil { break }
			time.Sleep(50 * time.Millisecond)
		}
		if rcfgErr != nil {
			log.Printf("[host-agent] clone %s reconfigure_net never landed: %v", sandboxID, rcfgErr)
		}
		// Wait for the guest to actually land the new IP before releasing
		// the mutex — otherwise the next clone in line starts running at
		// the same source IP before this one has flipped.
		time.Sleep(80 * time.Millisecond)
	}
	log.Printf("[host-agent] sandbox %s restored from %s/%s (pid=%d ip=%s tap=%s mac=%s clone=%t)", sandboxID, srcSandbox, snapshotID, cmd.Process.Pid, ip, tapName, mac, clone)
	return ip, nil
}

// ─────────────── snapshot template + restore-clone ───────────────
//
// Strategy (matches CubeSandbox's `fast_restore` pattern):
//
//   - Snapshot template = a paused-then-snapshotted reference VM stored under
//     /var/dnah/data/snapshot-templates/<name>/{config.json,state.json,memory-ranges,
//     rootfs-template.ext4, meta.json}.
//   - Each restore creates a per-clone dir with a reflinked rootfs and a patched
//     config.json (new TAP, new MAC, clone-specific rootfs path). The shared
//     `memory-ranges` and `state.json` are symlinked, so CH's restore opens the
//     memory file with MAP_PRIVATE and every clone CoW-shares physical pages
//     via the host page cache. Plus host-wide KSM dedupes pages further.
//   - The guest still believes its IP is the snapshot's IP. The host calls
//     reconfigure_net via invm-agent immediately after resume to swap to a unique
//     per-clone IP. A per-template mutex serializes this brief window so only
//     one clone is at the snapshot-time IP at a time.

// Refcounted per-key mutex map. The previous version leaked entries forever:
// every "snap:<sandboxID>" + "fork:<sandboxID>" key created a permanent map
// entry on first use and was never cleaned up. Long-lived host-agent →
// slow-leak the map.
//
// Pattern:
//   mu, release := snapTemplateLock(name)
//   mu.Lock(); defer release()
//
// release() unlocks AND decrements refcount; when refcount reaches 0 the
// entry is deleted from the map. Per-template names (warm-base-256 etc.)
// stay live across refcount=0 because the warm-pool maintainer reuses them
// every cycle — but per-sandbox names (`snap:sbx_xxx`, `fork:sbx_xxx`) get
// reaped after their critical section completes. Old call sites that used
// `defer mu.Unlock()` keep working — it's a no-op double-unlock; the
// release() is what actually cleans up.
type lockEntry struct {
	mu  sync.Mutex
	ref int
}
var snapshotTemplateMu sync.Mutex
var snapshotTemplateLocks = map[string]*lockEntry{}

func snapTemplateLock(name string) (*sync.Mutex, func()) {
	snapshotTemplateMu.Lock()
	e, ok := snapshotTemplateLocks[name]
	if !ok { e = &lockEntry{}; snapshotTemplateLocks[name] = e }
	e.ref++
	snapshotTemplateMu.Unlock()
	return &e.mu, func() {
		e.mu.Unlock()
		snapshotTemplateMu.Lock()
		e.ref--
		if e.ref <= 0 { delete(snapshotTemplateLocks, name) }
		snapshotTemplateMu.Unlock()
	}
}

type snapshotMeta struct {
	Name     string `json:"name"`     // template name
	GuestIP  string `json:"guestIp"`  // IP the guest believes it has
	GuestMac string `json:"guestMac"` // MAC the guest believes it has
	RamMb    int    `json:"ramMb"`
	Cpu      int    `json:"cpu"`
	BuiltAt  string `json:"builtAt"`
}

// snapshotTemplate pauses a running pool VM, takes a CH snapshot under
// /var/dnah/data/snapshot-templates/<name>/, and copies the live rootfs into
// the template dir as rootfs-template.ext4 (so reflink-clones can survive after
// the source sandbox is deleted). Source VM is killed afterwards.
func snapshotTemplate(sandboxID, templateName string) (any, error) {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok { return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID) }

	snapDir := filepath.Join(dataRoot, "snapshot-templates", templateName)
	if err := os.RemoveAll(snapDir); err != nil { return nil, err }
	if err := os.MkdirAll(snapDir, 0755); err != nil { return nil, err }

	// Pre-snapshot prep inside the guest: sync, drop_caches, zero-touch+madv free RAM.
	// Drops the unique-per-clone byte count after restore because zeroed pages
	// KSM-merge to a single shared page across all clones. Best-effort.
	prepGuestForSnapshot(sandboxID)

	start := time.Now()
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); err != nil {
		return nil, fmt.Errorf("pause: %w: %s", err, out)
	}
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "snapshot", "file://"+snapDir).CombinedOutput(); err != nil {
		exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").Run() // best-effort
		return nil, fmt.Errorf("snapshot: %w: %s", err, out)
	}
	snapMs := time.Since(start).Milliseconds()

	// Copy live rootfs into the template (reflink, ~0ms on XFS).
	srcRootfs := filepath.Join(v.jailDir, "rootfs.ext4")
	tplRootfs := filepath.Join(snapDir, "rootfs-template.ext4")
	if out, err := exec.Command("cp", "--reflink=auto", srcRootfs, tplRootfs).CombinedOutput(); err != nil {
		return nil, fmt.Errorf("copy rootfs to template: %w: %s", err, out)
	}

	// Write meta so future restores know the snapshot's guest IP/MAC.
	meta := snapshotMeta{
		Name: templateName, GuestIP: v.ip, GuestMac: v.mac,
		RamMb: 0, Cpu: 0, // filled if caller passes them via cmd payload
		BuiltAt: time.Now().UTC().Format(time.RFC3339),
	}
	mb, _ := json.Marshal(meta)
	_ = os.WriteFile(filepath.Join(snapDir, "meta.json"), mb, 0644)

	// Source no longer needed — kill it so its IP/TAP get released.
	stopVM(sandboxID)

	totalMs := time.Since(start).Milliseconds()
	var size int64
	filepath.Walk(snapDir, func(_ string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() { size += info.Size() }
		return nil
	})
	log.Printf("[host-agent] snapshot-template %s built in %dms (snap=%dms size=%dMB guestIp=%s)",
		templateName, totalMs, snapMs, size/1024/1024, meta.GuestIP)
	return map[string]any{
		"path":      snapDir,
		"guestIp":   meta.GuestIP,
		"guestMac":  meta.GuestMac,
		"sizeBytes": size,
		"snapMs":    snapMs,
		"totalMs":   totalMs,
	}, nil
}

// restoreClone restores a fresh sandbox from a snapshot-template.
// Allocates new IP/TAP/MAC, patches the snapshot config to use them, runs
// CH --restore (memory-ranges opens MAP_PRIVATE → CoW-shared across clones),
// resumes, then sends reconfigure_net to give the guest its new IP.
//
// Returns the new IP. Hot-path latency target: <100ms.
func restoreClone(sandboxID, templateName string, cpu, ramMb int) (string, error) {
	tStart := time.Now()
	snapDir := filepath.Join(dataRoot, "snapshot-templates", templateName)
	metaBytes, err := os.ReadFile(filepath.Join(snapDir, "meta.json"))
	if err != nil { return "", fmt.Errorf("snapshot-template %s missing meta: %w", templateName, err) }
	var meta snapshotMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil { return "", fmt.Errorf("snap meta: %w", err) }
	cfgBytes, err := os.ReadFile(filepath.Join(snapDir, "config.json"))
	if err != nil { return "", fmt.Errorf("read snap config: %w", err) }

	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, 0755); err != nil { return "", err }
	apiSock := filepath.Join(jailDir, "api.sock")
	cloneRootfs := filepath.Join(jailDir, "rootfs.ext4")
	cloneSnapDir := filepath.Join(jailDir, "snap")
	if err := os.MkdirAll(cloneSnapDir, 0755); err != nil { return "", err }

	// reflink the template rootfs (CoW — instant on XFS reflink=1)
	if out, err := exec.Command("cp", "--reflink=auto",
		filepath.Join(snapDir, "rootfs-template.ext4"), cloneRootfs).CombinedOutput(); err != nil {
		return "", fmt.Errorf("reflink rootfs: %w: %s", err, out)
	}

	// Allocate fresh IP/TAP/MAC for this clone.
	ipOct, newIP, newMac, err := allocIP()
	if err != nil { return "", err }
	tapName := fmt.Sprintf("dnah-clo-%d", ipOct)
	if err := setupTAP(tapName, newMac); err != nil {
		releaseIP(ipOct); return "", fmt.Errorf("setupTAP: %w", err)
	}

	// Start virtio-fs daemon BEFORE CH restore — the snapshot config
	// references an fs.socket path; CH connects to it during restore. If
	// the daemon isn't listening, CH dies with "Cannot create virtio-fs
	// device: Connection to socket failed". The patched config points fs
	// at this clone's socket; here we make sure the daemon is there.
	cloneVfsdSock := filepath.Join(jailDir, "virtiofs.sock")
	if _, _, vfsdErr := startVirtiofsd(sandboxID, jailDir); vfsdErr != nil {
		teardownTAP(tapName); releaseIP(ipOct); return "", fmt.Errorf("startVirtiofsd: %w", vfsdErr)
	}

	// Patch the snapshot's config.json: rewrite TAP, MAC, rootfs path,
	// vsock socket, AND virtiofs socket → all clone-specific. CH reads the
	// config inside the snap dir at restore time.
	patched, err := patchSnapshotConfig(cfgBytes, meta.GuestMac, newMac, tapName, cloneRootfs, filepath.Join(jailDir, "vsock.sock"), cloneVfsdSock)
	if err != nil { teardownTAP(tapName); releaseIP(ipOct); return "", err }
	if err := os.WriteFile(filepath.Join(cloneSnapDir, "config.json"), patched, 0644); err != nil {
		teardownTAP(tapName); releaseIP(ipOct); return "", err
	}
	// Symlink the heavy shared files — memory-ranges is what gives us page-sharing across clones.
	for _, f := range []string{"state.json", "memory-ranges"} {
		_ = os.Remove(filepath.Join(cloneSnapDir, f))
		if err := os.Symlink(filepath.Join(snapDir, f), filepath.Join(cloneSnapDir, f)); err != nil {
			teardownTAP(tapName); releaseIP(ipOct); return "", fmt.Errorf("symlink %s: %w", f, err)
		}
	}

	// Spawn CH with --restore. Bare flags only: memory/cpu/disk/net all come from the
	// patched config.json that CH loads via source_url=file://...
	// CH process spawn itself does NOT need the snapshot mutex — only the brief window
	// where the guest is alive at the snapshot's original IP needs serialization.
	args := []string{
		"--api-socket", apiSock,
		"--restore", "source_url=file://" + cloneSnapDir + ",prefault=off",
		"--seccomp", "true",
	}
	cmd := launchCH(sandboxID, cpu, ramMb, args)
	chLog := openLogShared(jailDir, "ch.log"); cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		teardownTAP(tapName); releaseIP(ipOct); return "", fmt.Errorf("ch restore start: %w", err)
	}
	// Track in vms[] IMMEDIATELY so sweepOrphanCH (60s ticker) doesn't kill us
	// during the api.sock-wait + template-mutex + resume window below (can be
	// hundreds of ms for 8 GB Kortix snapshots). watchCHExit also needs this
	// entry to publish failed-start if CH dies during setup.
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd: cmd, jailDir: jailDir, apiSock: apiSock,
		vsockCid: 0, tapName: tapName, ip: meta.GuestIP, mac: newMac,
		cpu: cpu, ramMb: ramMb,
	}
	vmsMu.Unlock()
	go watchCHExit(sandboxID, cmd)
	tCh := time.Now()

	// Wait for api.sock to exist (CH writes it once it's ready).
	for i := 0; i < 200; i++ {
		if _, err := os.Stat(apiSock); err == nil { break }
		time.Sleep(2 * time.Millisecond)
	}

	// ── critical section: only one clone may be at snapshot.GuestIP at a time ──
	// We hold the per-template mutex from JUST BEFORE resume to JUST AFTER reconfigure_net
	// returns. Outside this window, multiple restores can run in parallel.
	mu, release := snapTemplateLock(templateName)
	mu.Lock()
	// Per-template names stay live across cycles (warm-pool reuses), but
	// the refcount keeps the entry pinned only while critical section runs.

	// Resume: CH 51 restore comes up Paused (verified empirically).
	if out, err := exec.Command("ch-remote", "--api-socket", apiSock, "resume").CombinedOutput(); err != nil {
		if !strings.Contains(string(out), "VM is not Paused") && !strings.Contains(string(out), "Running") {
			log.Printf("[host-agent] resume warn: %s", out)
		}
	}
	tResume := time.Now()

	// Wait for invm-agent to be reachable on this clone's vsock socket.
	// (Vsock is independent of guest IP, so the previous "snapshot's original
	// IP" race is gone — we just probe the socket the host owns.)
	// Timeout scales with the snapshot size: 8 GiB Kortix snapshots can take
	// several seconds to mmap on a cold page cache; the dnah-base 256 MB
	// snapshot was always sub-second.
	postRestoreTimeout := 5 * time.Second
	if v := os.Getenv("DNAH_POST_RESTORE_TIMEOUT_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n < 120 {
			postRestoreTimeout = time.Duration(n) * time.Second
		}
	}
	conn, err := dialGuestForSandbox(sandboxID, guestPort, postRestoreTimeout)
	if err != nil {
		release()
		stopVM(sandboxID); return "", fmt.Errorf("guest unreachable post-restore: %w", err)
	}
	conn.Close()
	tReady := time.Now()

	// Send reconfigure_net (host-agent reads only the OK reply; the actual ip flush+add
	// runs in a goroutine on the guest side AFTER the reply is sent).
	cfg := map[string]any{"op": "reconfigure_net", "ip": newIP, "mask": netmaskBits, "gateway": hostGwIP, "iface": "eth0"}
	if err := guestSendRaw(sandboxID, cfg, 2*time.Second); err != nil {
		release()
		stopVM(sandboxID); return "", fmt.Errorf("reconfigure_net: %w", err)
	}
	tReconf := time.Now()
	release()
	// ── end critical section ──

	// Update the in-memory IP to the new one. Routing-wise, the guest still answers on the old
	// IP momentarily until its `ip addr flush` completes (microseconds).
	vmsMu.Lock()
	vms[sandboxID].ip = newIP
	vmsMu.Unlock()

	// Quick reachability check via vsock — IP-independent.
	if c, err := dialGuestForSandbox(sandboxID, guestPort, 1*time.Second); err == nil { c.Close() }

	log.Printf("[perf] %s restoreClone TOTAL=%dms ch=%dms resume=%dms ready=%dms reconf=%dms (oldIp=%s newIp=%s tap=%s)",
		sandboxID,
		time.Since(tStart).Milliseconds(),
		tCh.Sub(tStart).Milliseconds(),
		tResume.Sub(tCh).Milliseconds(),
		tReady.Sub(tResume).Milliseconds(),
		tReconf.Sub(tReady).Milliseconds(),
		meta.GuestIP, newIP, tapName,
	)
	return newIP, nil
}

// patchSnapshotConfig rewrites the net device's tap+mac and the disk path in a CH config.json.
// Also forces memory.mergeable=true so KSM dedupes pages across all clones of this snapshot.
// `newVfsdSock` (optional) rewrites the virtio-fs vhost-user socket to point at the clone's
// per-jail daemon instead of the builder's stale path (the snapshot bakes in absolute paths).
func patchSnapshotConfig(cfg []byte, oldMac, newMac, newTap, newDiskPath, newVsockSock string, newVfsdSock ...string) ([]byte, error) {
	var c map[string]any
	if err := json.Unmarshal(cfg, &c); err != nil { return nil, fmt.Errorf("config json: %w", err) }
	// memory.mergeable=true → CH calls madvise(MADV_MERGEABLE) on guest RAM,
	// host KSM daemon then dedupes identical pages across all clones (10× → 1×).
	if mem, ok := c["memory"].(map[string]any); ok {
		mem["mergeable"] = true
	}
	if nets, ok := c["net"].([]any); ok {
		for _, n := range nets {
			nm, _ := n.(map[string]any)
			if nm == nil { continue }
			nm["tap"] = newTap
			nm["mac"] = newMac
			delete(nm, "host_mac")
		}
	}
	if disks, ok := c["disks"].([]any); ok && len(disks) > 0 {
		if d, ok := disks[0].(map[string]any); ok { d["path"] = newDiskPath }
	}
	// Vsock device must point at this clone's socket (snapshot has the source
	// sandbox's path embedded; if we don't override it, the restored VM tries
	// to bind a socket at the source's jail dir — fails or, worse, collides).
	if newVsockSock != "" {
		if vs, ok := c["vsock"].(map[string]any); ok {
			vs["socket"] = newVsockSock
		}
	}
	// virtio-fs vhost-user socket: snapshot has the BUILDER's
	// /var/dnah/data/vms/<builderId>/virtiofs.sock path; CH on restore
	// tries to connect there and fails with "Cannot create virtio-fs device:
	// Connection to socket failed" — the builder's daemon is gone.
	// Rewrite to this clone's per-jail socket. Caller must startVirtiofsd
	// against that path BEFORE invoking CH restore.
	if len(newVfsdSock) > 0 && newVfsdSock[0] != "" {
		if fss, ok := c["fs"].([]any); ok {
			for _, f := range fss {
				if fm, ok := f.(map[string]any); ok {
					fm["socket"] = newVfsdSock[0]
				}
			}
		}
	}
	// Serial / debug-console / console: snapshot carries the BUILDER's host
	// paths (e.g. serial.file=.../sbx_builder/console.log when DNAH_SERIAL_LOG=1).
	// On clone restore CH tries to open those paths and fails with NotFound.
	//
	// Critical: only PRESERVE the device's existing mode (don't promote Off→File).
	// The snapshot's saved device state has fixed PCI slot assignments; flipping
	// a device from Off to File adds a NEW PCI device that collides with what
	// the saved state expects → "AlreadyInUsePciDeviceSlot(1)" CH restore fail.
	//
	// For mode=File devices (typically `serial`), we MUST keep them File-backed
	// AND point them at a sink that never blocks. Reasoning: with a File-mode
	// serial in the snapshot, the guest kernel's tty driver queues bytes to the
	// virtio queue; CH drains the queue and write(2)s to the file. If we change
	// to mode=Off, CH stops draining → guest queue fills → guest's write() to
	// /dev/console blocks on `iterate_tty_write`. Bun's s6-overlay services
	// inherit /dev/console for stdout/stderr; once Bun's main thread blocks in
	// a write, the JS event loop freezes (TCP listener accepts but no handler
	// ever runs). Verified empirically with kortix-master pid 637.
	//
	// Solution: keep mode=File but rewrite the file path to /dev/null so CH
	// always-succeeds drains the queue without keeping any disk state.
	for _, key := range []string{"serial", "console", "debug_console"} {
		if d, ok := c[key].(map[string]any); ok {
			if mode, _ := d["mode"].(string); mode == "File" {
				d["file"] = "/dev/null"
			} else {
				// Was Off (or Pty/Tty/Socket) in the snapshot — leave as-is.
				// Just clear the stale builder file/socket reference.
				d["file"] = nil
				d["socket"] = nil
			}
		}
	}
	out, err := json.Marshal(c)
	if err != nil { return nil, err }
	return out, nil
}

// prepGuestForSnapshot asks invm-agent to sync + drop_caches + zero-touch free RAM.
// Best-effort — silently skips if the guest agent isn't reachable. Cuts per-clone
// unique bytes ~30-40 % by giving KSM more zero pages to dedup across clones.
func prepGuestForSnapshot(sandboxID string) {
	_ = guestSendRaw(sandboxID, map[string]any{"op": "prep_snapshot"}, 5*time.Second)
}

// guestSendRaw opens a vsock connection to invm-agent (via the per-sandbox
// CH unix socket), writes one length-prefixed JSON request, reads the reply.
func guestSendRaw(sandboxID string, payload map[string]any, timeout time.Duration) error {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, timeout)
	if err != nil { return err }
	defer conn.Close()
	body, _ := json.Marshal(payload)
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(body)))
	conn.SetWriteDeadline(time.Now().Add(timeout))
	if _, err := conn.Write(hdr); err != nil { return err }
	if _, err := conn.Write(body); err != nil { return err }
	conn.SetReadDeadline(time.Now().Add(timeout))
	rh := make([]byte, 4)
	if _, err := io.ReadFull(conn, rh); err != nil { return err }
	n := binary.BigEndian.Uint32(rh)
	if n > 1<<20 { return fmt.Errorf("oversized reply %d", n) }
	rb := make([]byte, n)
	if _, err := io.ReadFull(conn, rb); err != nil { return err }
	var r map[string]any
	if err := json.Unmarshal(rb, &r); err != nil { return err }
	if ok, _ := r["ok"].(bool); !ok {
		errStr, _ := r["error"].(string)
		return fmt.Errorf("guest err: %s", errStr)
	}
	return nil
}

// recoverRunningVMs scans /var/dnah/data/vms/* for CH processes that survived
// a host-agent restart. For each one with a live api.sock that responds to
// `ch-remote info`, it reconstructs the in-memory vmEntry so subsequent ops
// (stop, exec via direct TCP fallback, file ops) keep working.
func recoverRunningVMs() {
	root := filepath.Join(dataRoot, "vms")
	entries, err := os.ReadDir(root)
	if err != nil { return }
	recovered := 0
	for _, e := range entries {
		if !e.IsDir() { continue }
		sandboxID := e.Name()
		if !strings.HasPrefix(sandboxID, "sbx_") { continue }
		jailDir := filepath.Join(root, sandboxID)
		apiSock := filepath.Join(jailDir, "api.sock")
		if _, err := os.Stat(apiSock); err != nil { continue }
		out, err := exec.Command("ch-remote", "--api-socket", apiSock, "info").Output()
		if err != nil {
			// dead socket — clean up so it doesn't confuse future spawns
			_ = os.Remove(apiSock)
			continue
		}
		var info struct {
			Config struct {
				Net []struct{ Tap, Mac string } `json:"net"`
			} `json:"config"`
		}
		if err := json.Unmarshal(out, &info); err != nil { continue }
		if len(info.Config.Net) == 0 { continue }
		tap := info.Config.Net[0].Tap
		mac := info.Config.Net[0].Mac
		// IP recovered from MAC last two octets (allocIP encodes 02:42:00:00:HI:LO).
		var hi, lo int
		if n, _ := fmt.Sscanf(mac[len(mac)-5:len(mac)-3], "%x", &hi); n == 0 { continue }
		if n, _ := fmt.Sscanf(mac[len(mac)-2:], "%x", &lo); n == 0 { continue }
		ip := fmt.Sprintf("10.42.%d.%d", hi, lo)
		ipMu.Lock(); usedIPs[(hi<<8)|lo] = true; ipMu.Unlock()
		vmsMu.Lock()
		vms[sandboxID] = &vmEntry{
			cmd: nil, // can't recover process handle, but we don't need it for normal ops
			jailDir: jailDir, apiSock: apiSock, tapName: tap, ip: ip, mac: mac,
		}
		vmsMu.Unlock()
		recovered++
	}
	log.Printf("[host-agent] recovered %d in-flight VMs from disk", recovered)
}

// recoverOneFromDisk reconstructs a single sandbox's vmEntry from disk + ch-remote info.
// Useful when an op (stop/exec/etc) hits an entry missing from vms because of a
// host-agent restart that happened mid-flight.
func recoverOneFromDisk(sandboxID string) (*vmEntry, error) {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	apiSock := filepath.Join(jailDir, "api.sock")
	if _, err := os.Stat(apiSock); err != nil { return nil, fmt.Errorf("no api.sock at %s", apiSock) }
	out, err := exec.Command("ch-remote", "--api-socket", apiSock, "info").Output()
	if err != nil { return nil, fmt.Errorf("ch-remote info: %w", err) }
	var info struct {
		Config struct {
			Net []struct{ Tap, Mac string } `json:"net"`
		} `json:"config"`
	}
	if err := json.Unmarshal(out, &info); err != nil { return nil, fmt.Errorf("info parse: %w", err) }
	if len(info.Config.Net) == 0 { return nil, fmt.Errorf("no net device in CH info") }
	tap := info.Config.Net[0].Tap
	mac := info.Config.Net[0].Mac
	var hi, lo int
	fmt.Sscanf(mac[len(mac)-5:len(mac)-3], "%x", &hi)
	fmt.Sscanf(mac[len(mac)-2:], "%x", &lo)
	ip := fmt.Sprintf("10.42.%d.%d", hi, lo)
	v := &vmEntry{cmd: nil, jailDir: jailDir, apiSock: apiSock, tapName: tap, ip: ip, mac: mac}
	vmsMu.Lock(); vms[sandboxID] = v; vmsMu.Unlock()
	ipMu.Lock(); usedIPs[(hi<<8)|lo] = true; ipMu.Unlock()
	log.Printf("[recover-on-demand] %s reconstructed from disk (ip=%s tap=%s)", sandboxID, ip, tap)
	return v, nil
}

// ─────────────── stop / start lifecycle (identity preserved) ───────────────
//
// pauseAndSave snapshots a running sandbox to /var/dnah/data/vms/<id>/stop-snap/,
// kills the CH process, releases TAP/IP. The sandbox row stays in the DB; only
// state moves to 'stopped'. loadAndResume reverses this: recreates the SAME tap
// + IP, restores from the snap dir, resumes. Internal IP and identity preserved.

type stopSnapMeta struct {
	IP     string `json:"ip"`
	Mac    string `json:"mac"`
	Tap    string `json:"tap"`
	Rootfs string `json:"rootfs"`
	// Cpu + RamMb persisted at pause time so loadAndResume can recreate
	// the per-VM cgroup scope with the right caps. Older meta.json files
	// without these fields fall back to no-per-VM-cgroup launch.
	Cpu   int `json:"cpu,omitempty"`
	RamMb int `json:"ram_mb,omitempty"`
}

func pauseAndSave(sandboxID string) error {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok {
		// vms map lost the entry across a host-agent restart and recoverRunningVMs
		// missed it. Try to recover-on-demand from disk: if the sandbox dir + a live
		// api.sock are present, reconstruct the vmEntry from CH info and proceed.
		recovered, err := recoverOneFromDisk(sandboxID)
		if err != nil { return fmt.Errorf("sandbox %s not running on this host: %w", sandboxID, err) }
		v = recovered
	}

	snapDir := filepath.Join(v.jailDir, "stop-snap")
	if err := os.RemoveAll(snapDir); err != nil { return err }
	if err := os.MkdirAll(snapDir, 0755); err != nil { return err }

	t := time.Now()
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); err != nil {
		return fmt.Errorf("pause: %w: %s", err, out)
	}
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "snapshot", "file://"+snapDir).CombinedOutput(); err != nil {
		// best-effort resume; caller's row will stay 'running' since we returned error
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").Run()
		return fmt.Errorf("snapshot: %w: %s", err, out)
	}

	meta := stopSnapMeta{IP: v.ip, Mac: v.mac, Tap: v.tapName, Rootfs: filepath.Join(v.jailDir, "rootfs.ext4"), Cpu: v.cpu, RamMb: v.ramMb}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil { return err }

	// Tear down the CH process and TAP. The rootfs file stays where it is so
	// loadAndResume can find it. The IP slot is freed; we'll re-reserve it on start.
	stopVMKeepDisk(sandboxID)
	log.Printf("[host-agent] sandbox %s paused+saved in %dms (snap=%s)", sandboxID, time.Since(t).Milliseconds(), snapDir)
	return nil
}

func loadAndResume(sandboxID string) (string, error) {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	snapDir := filepath.Join(jailDir, "stop-snap")
	mb, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err != nil { return "", fmt.Errorf("read stop-meta: %w", err) }
	var meta stopSnapMeta
	if err := json.Unmarshal(mb, &meta); err != nil { return "", err }

	t := time.Now()
	// Reserve the IP slot (it was released on stop).
	var hi, lo int
	if n, _ := fmt.Sscanf(meta.IP, "10.42.%d.%d", &hi, &lo); n == 2 {
		ipMu.Lock(); usedIPs[(hi<<8)|lo] = true; ipMu.Unlock()
	}
	// Recreate TAP with the same name+MAC so the snapshot's net config matches.
	teardownTAP(meta.Tap) // best-effort cleanup of any zombie
	if err := setupTAP(meta.Tap, meta.Mac); err != nil {
		return "", fmt.Errorf("setupTAP %s: %w", meta.Tap, err)
	}

	apiSock := filepath.Join(jailDir, "api.sock")
	// Unlink stale unix sockets left behind by the previous CH process.
	// pauseAndSave SIGTERM/SIGKILLs CH but the kernel does NOT auto-unlink the
	// bound file path on process death, so the new CH's bind() fails with
	// EADDRINUSE and exits silently → "CH died unexpectedly" → failed-start.
	// This was causing every snapshot/restore round-trip on the /stop+/start
	// path to flip the sandbox to failed-start.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	// Restart virtiofsd at the SAME socket path before CH --restore. The CH
	// snapshot config references --fs socket=<jailDir>/virtiofs.sock; that
	// socket was unlinked when pauseAndSave killed the prior virtiofsd. If we
	// don't bring it back, CH starts then dies immediately with "VM could not
	// resume" because the vhost-user device can't connect. The share dir itself
	// is preserved across pause (stopVMKeepDisk doesn't remove jailDir/share).
	vfsdCmd, _, vfsdErr := startVirtiofsd(sandboxID, jailDir)
	if vfsdErr != nil {
		// Don't fail the whole resume — if the original sandbox was spawned by
		// an older host-agent it might not have a share dir and the snapshot
		// config might not include --fs at all. Let CH try; if it depended on
		// virtiofsd it'll die and we'll surface the failed-start cleanly.
		log.Printf("[host-agent] resume %s: virtiofsd restart failed (proceeding): %v", sandboxID, vfsdErr)
	}

	args := []string{
		"--api-socket", apiSock,
		"--restore", "source_url=file://" + snapDir + ",prefault=off",
		"--seccomp", "true",
	}
	cmd := launchCH(sandboxID, meta.Cpu, meta.RamMb, args)
	chLog := openLogShared(jailDir, "ch.log"); cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		killVirtiofsd(vfsdCmd)
		teardownTAP(meta.Tap)
		return "", fmt.Errorf("ch start: %w", err)
	}
	// Track immediately so sweepOrphanCH doesn't reap us during the
	// api.sock-wait + resume window.
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{cmd: cmd, virtiofsdCmd: vfsdCmd, jailDir: jailDir, apiSock: apiSock, tapName: meta.Tap, ip: meta.IP, mac: meta.Mac, cpu: meta.Cpu, ramMb: meta.RamMb}
	vmsMu.Unlock()
	go watchCHExit(sandboxID, cmd)
	for i := 0; i < 200; i++ {
		if _, err := os.Stat(apiSock); err == nil { break }
		time.Sleep(2 * time.Millisecond)
	}
	if out, err := exec.Command("ch-remote", "--api-socket", apiSock, "resume").CombinedOutput(); err != nil {
		if !strings.Contains(string(out), "VM is not Paused") && !strings.Contains(string(out), "Running") {
			log.Printf("[host-agent] resume warn: %s", out)
		}
	}
	if !waitForGuestReady(sandboxID, 30*time.Second) {
		return "", fmt.Errorf("guest not ready post-resume")
	}
	log.Printf("[host-agent] sandbox %s resumed from stop-snap in %dms (ip=%s)", sandboxID, time.Since(t).Milliseconds(), meta.IP)
	return meta.IP, nil
}

// killCHAndWait kills the CH process group and BLOCKS until reaped + the
// rootfs flock is released. The previous flow (SIGTERM → 3s → SIGKILL → return)
// raced loadAndResume's CH spawn against the kernel actually freeing CH's
// disk lock + api.sock — the new CH would then fail with
// `Failed to get Write lock for disk image` and die silently → failed-start.
func killCHAndWait(cmd *exec.Cmd, jailDir string) {
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _, _ = cmd.Process.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-done   // ALWAYS wait for reap, no early return
		}
	}

	// Belt-and-braces: also kill any OTHER cloud-hypervisor processes whose
	// --api-socket points into this jailDir. The vms[] entry might track only
	// one Cmd handle, but a restart/recovery cycle (or a previous botched
	// pause) can leave a second CH running on the same jail — that ghost
	// holds the rootfs flock and a subsequent --restore hits AlreadyLocked
	// → failed-start. pgrep is cheap; ~5 ms.
	killOrphanCHForJail(jailDir)

	// CH may release the flock asynchronously (kernel close-on-exit). Poll the
	// rootfs file with a non-blocking exclusive flock until it succeeds, capped
	// at 10s. Without this, the next CH on the SAME jail dir hits
	// `AlreadyLocked` and exits → failed-start.
	rootfs := filepath.Join(jailDir, "rootfs.ext4")
	if _, err := os.Stat(rootfs); err == nil {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			f, err := os.OpenFile(rootfs, os.O_RDWR, 0)
			if err != nil { time.Sleep(50 * time.Millisecond); continue }
			if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				f.Close()
				return
			}
			f.Close()
			time.Sleep(50 * time.Millisecond)
		}
		log.Printf("[host-agent] killCHAndWait: rootfs %s still locked after 10s; resume may fail with AlreadyLocked", rootfs)
	}
}

// killOrphanCHForJail finds and kills any cloud-hypervisor processes whose
// --api-socket sits inside the given jail directory. Used by killCHAndWait to
// catch ghost CH processes that escape the tracked Cmd handle.
func killOrphanCHForJail(jailDir string) {
	out, err := exec.Command("pgrep", "-af", "cloud-hypervisor").Output()
	if err != nil { return }
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || !strings.Contains(line, "/usr/local/bin/cloud-hypervisor") { continue }
		if !strings.Contains(line, jailDir) { continue }
		fields := strings.Fields(line)
		if len(fields) < 1 { continue }
		pid, _ := strconv.Atoi(fields[0])
		if pid <= 0 { continue }
		_ = syscall.Kill(pid, syscall.SIGKILL)
		// Best-effort reap; on Linux you can't waitpid on someone else's child,
		// but the parent (typically systemd or the previous host-agent) handles
		// the SIGCHLD. We just need the flock released, which the kernel does
		// on close-on-exit.
	}
}

// stopVMKeepDisk: like stopVM but does NOT remove the jail dir (rootfs + stop-snap stay).
// killVirtiofsd kills the per-sandbox virtio-fs daemon. Safe on nil.
// SIGTERM first so it can flush, fall back to SIGKILL after 500ms.
func killVirtiofsd(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil { return }
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _, _ = cmd.Process.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
}

func stopVMKeepDisk(sandboxID string) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	delete(vms, sandboxID)
	vmsMu.Unlock()
	if !ok { return }
	killCHAndWait(v.cmd, v.jailDir)
	killVirtiofsd(v.virtiofsdCmd)
	if v.tapName != "" { teardownTAP(v.tapName) }
	if v.ip != "" {
		var hi, lo int
		if n, _ := fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); n == 2 {
			releaseIP((hi << 8) | lo)
		}
	}
	// jailDir kept on disk so resume can find rootfs + stop-snap + share/
	log.Printf("[host-agent] sandbox %s paused (kept disk, released ip=%s tap=%s)", sandboxID, v.ip, v.tapName)
}

func stopVM(sandboxID string) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	delete(vms, sandboxID)
	vmsMu.Unlock()
	if !ok { return }
	killCHAndWait(v.cmd, v.jailDir)
	killVirtiofsd(v.virtiofsdCmd)
	if v.tapName != "" { teardownTAP(v.tapName) }
	if v.ip != "" {
		var hi, lo int
		if n, _ := fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); n == 2 {
			releaseIP((hi << 8) | lo)
		}
	}
	// Release GPUs back to the pool.
	vmGpuAssignmentsMu.Lock()
	if bdfs, ok := vmGpuAssignments[sandboxID]; ok {
		releaseGPUs(bdfs)
		delete(vmGpuAssignments, sandboxID)
	}
	vmGpuAssignmentsMu.Unlock()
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

const guestPort = 18047 // matches invm-agent control port

// startVsockRPCProxy serves a tiny HTTPS endpoint that lets a remote control
// plane forward framed-JSON RPCs to a sandbox's vsock socket. It exists so
// the CP can live on a separate machine — the unix socket only makes sense
// on the host where CH runs.
//
// Two paths:
//
//   POST /v1/vsock-rpc/<sandbox-id>          — single request, single reply
//     For ops whose reply is one framed-JSON frame: ping/exec/stat/list/
//     mkdir/delete/write_file.
//
//   POST /v1/vsock-rpc-stream/<sandbox-id>   — single request, streamed reply
//     For ops whose reply is "ack frame + raw bytes until EOF": read_file.
//     The handler pipes everything from the vsock conn to the response body
//     and flushes — the client reads frame header + N bytes + close.
//
// Auth layers, outermost to innermost:
//   1. nftables on the host: only CP-box source IP can SYN to :18048
//   2. TLS terminates here (DNAH_VSOCK_RPC_TLS_CERT/_KEY)
//   3. Optional mTLS — when DNAH_VSOCK_RPC_CLIENT_CA is set, the client must
//      present a cert signed by that CA, verified by ClientAuth=Require
//   4. Bearer ADMIN_TOKEN
//   5. Sandbox-id allowlist (sbx_<ulid>, no path tricks)
func startVsockRPCProxy(addr string) {
	expectedToken := strings.TrimSpace(os.Getenv("ADMIN_TOKEN"))
	if expectedToken == "" {
		log.Fatalf("[vsock-rpc] ADMIN_TOKEN must be set when DNAH_VSOCK_RPC_LISTEN is set")
	}
	certFile := os.Getenv("DNAH_VSOCK_RPC_TLS_CERT")
	keyFile  := os.Getenv("DNAH_VSOCK_RPC_TLS_KEY")
	if certFile == "" || keyFile == "" {
		log.Fatalf("[vsock-rpc] DNAH_VSOCK_RPC_TLS_CERT and _KEY must be set — refusing to serve cleartext")
	}

	// mTLS: when DNAH_VSOCK_RPC_CLIENT_CA is set we require the caller to
	// present a client cert signed by that CA. We use VerifyClientCertIfGiven
	// off — we want hard-required. This is layer 3 of the defence stack
	// (firewall → TLS server cert → client cert → bearer).
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile := os.Getenv("DNAH_VSOCK_RPC_CLIENT_CA"); caFile != "" {
		caPEM, err := os.ReadFile(caFile)
		if err != nil {
			log.Fatalf("[vsock-rpc] read client CA %s: %v", caFile, err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(caPEM) {
			log.Fatalf("[vsock-rpc] no PEM certs in client CA %s", caFile)
		}
		tlsCfg.ClientCAs = pool
		tlsCfg.ClientAuth = tls.RequireAndVerifyClientCert
		log.Printf("[vsock-rpc] mTLS enabled, client certs verified against %s", caFile)
	}

	// Shared bearer + sandbox-id gate. Uses constant-time comparison so a
	// remote attacker can't byte-by-byte recover the token via response-time
	// differential. Allowed methods are caller-supplied so the PTY upgrade
	// path can use GET while RPC paths stay POST-only.
	expectedHeader := []byte("Bearer " + expectedToken)
	checkAuthM := func(w http.ResponseWriter, r *http.Request, prefix string, allowed ...string) (string, bool) {
		ok := false
		for _, m := range allowed { if r.Method == m { ok = true; break } }
		if !ok {
			w.WriteHeader(http.StatusMethodNotAllowed); return "", false
		}
		got := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(got, expectedHeader) != 1 {
			w.WriteHeader(http.StatusUnauthorized); _, _ = w.Write([]byte("bad token")); return "", false
		}
		sandboxID := strings.TrimPrefix(r.URL.Path, prefix)
		if !strings.HasPrefix(sandboxID, "sbx_") || strings.ContainsAny(sandboxID, "/.") {
			w.WriteHeader(http.StatusBadRequest); _, _ = w.Write([]byte("bad sandbox id")); return "", false
		}
		return sandboxID, true
	}
	checkAuth := func(w http.ResponseWriter, r *http.Request, prefix string) (string, bool) {
		return checkAuthM(w, r, prefix, http.MethodPost)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vsock-rpc/", func(w http.ResponseWriter, r *http.Request) {
		sandboxID, ok := checkAuth(w, r, "/v1/vsock-rpc/")
		if !ok { return }
		body, err := io.ReadAll(io.LimitReader(r.Body, 16*1024*1024))
		if err != nil { w.WriteHeader(http.StatusBadRequest); return }

		conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
		if err != nil {
			http.Error(w, fmt.Sprintf("vsock dial: %v", err), http.StatusBadGateway); return
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(60 * time.Second))
		if _, err := conn.Write(body); err != nil {
			http.Error(w, fmt.Sprintf("vsock write: %v", err), http.StatusBadGateway); return
		}
		hdr := make([]byte, 4)
		if _, err := io.ReadFull(conn, hdr); err != nil {
			http.Error(w, fmt.Sprintf("vsock read header: %v", err), http.StatusBadGateway); return
		}
		n := binary.BigEndian.Uint32(hdr)
		if n > 16*1024*1024 {
			http.Error(w, fmt.Sprintf("oversized framed reply %d", n), http.StatusBadGateway); return
		}
		reply := make([]byte, 4+int(n))
		copy(reply, hdr)
		if _, err := io.ReadFull(conn, reply[4:]); err != nil {
			http.Error(w, fmt.Sprintf("vsock read body: %v", err), http.StatusBadGateway); return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Dnah-Sandbox", sandboxID)
		_, _ = w.Write(reply)
	})

	// Stream path — for read_file. The agent's reply is one framed-JSON ack
	// (ok/size/mode) followed by `size` raw bytes followed by socket close.
	// We don't need to parse the frame here; we just pipe everything we read
	// from the vsock conn back to the HTTP response body, flushing as we go.
	// Cap the total bytes piped at MAX_READ_FILE_BYTES so a misbehaving guest
	// can't fill our pipe.
	const maxReadFileBytes = 256 * 1024 * 1024
	mux.HandleFunc("/v1/vsock-rpc-stream/", func(w http.ResponseWriter, r *http.Request) {
		sandboxID, ok := checkAuth(w, r, "/v1/vsock-rpc-stream/")
		if !ok { return }
		body, err := io.ReadAll(io.LimitReader(r.Body, 1*1024*1024)) // request side is tiny — just the JSON RPC frame
		if err != nil { w.WriteHeader(http.StatusBadRequest); return }

		conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
		if err != nil {
			http.Error(w, fmt.Sprintf("vsock dial: %v", err), http.StatusBadGateway); return
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(300 * time.Second)) // big files
		if _, err := conn.Write(body); err != nil {
			http.Error(w, fmt.Sprintf("vsock write: %v", err), http.StatusBadGateway); return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Dnah-Sandbox", sandboxID)
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		// Pipe vsock → HTTP body. io.CopyN with a LimitReader caps it at the
		// max read size. The agent closes the socket after sending size bytes,
		// which surfaces as io.EOF here — that's the normal happy-path end.
		n, copyErr := io.Copy(w, io.LimitReader(conn, int64(maxReadFileBytes)+4))
		if flusher != nil { flusher.Flush() }
		if copyErr != nil && copyErr != io.EOF {
			log.Printf("[vsock-rpc-stream] %s: copied %d B, err=%v", sandboxID, n, copyErr)
		}
	})

	// Bidirectional pipe for the in-VM PTY. The CP's browser-terminal handler
	// can't reach the in-VM agent directly (it's vsock-only and the CP isn't on
	// the host bridge), so the CP opens a TLS connection HERE, sends an HTTP
	// Upgrade with `Upgrade: dnah-pty`, and from the 101 response onwards we
	// hijack the TCP socket and pipe raw bytes between it and the in-VM agent's
	// PTY mode (op=pty handshake first). This replaces the broken
	// `Bun.connect("10.42.x.x:18047")` path the CP used before — that hung
	// forever because invm-agent only listens on AF_VSOCK now.
	mux.HandleFunc("/v1/vsock-rpc-pty/", func(w http.ResponseWriter, r *http.Request) {
		sandboxID, ok := checkAuthM(w, r, "/v1/vsock-rpc-pty/", http.MethodGet)
		if !ok { return }
		if !strings.EqualFold(r.Header.Get("Upgrade"), "dnah-pty") {
			http.Error(w, "expected Upgrade: dnah-pty", http.StatusUpgradeRequired); return
		}
		hj, ok := w.(http.Hijacker)
		if !ok { http.Error(w, "no hijack", http.StatusInternalServerError); return }
		clientConn, brw, err := hj.Hijack()
		if err != nil { return }
		defer clientConn.Close()

		vsockConn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
		if err != nil {
			_, _ = brw.Writer.WriteString("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
			brw.Writer.Flush(); return
		}
		defer vsockConn.Close()

		// Send the in-VM agent's `pty` handshake (4-byte BE length + JSON).
		hb := []byte(`{"op":"pty"}`)
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, uint32(len(hb)))
		if _, err := vsockConn.Write(hdr); err != nil { return }
		if _, err := vsockConn.Write(hb); err != nil { return }

		// Tell the client the upgrade is done. After this, the connection is
		// raw bidirectional bytes — no more HTTP framing.
		if _, err := brw.Writer.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: dnah-pty\r\nConnection: Upgrade\r\n\r\n"); err != nil { return }
		if err := brw.Writer.Flush(); err != nil { return }

		// Drain anything brw already buffered (the in-VM agent's pty ack JSON
		// arrives almost immediately after the handshake; we want it out of
		// the bufio reader and into the client).
		// NOTE: brw is the buffered reader/writer for clientConn. Reads from
		// brw.Reader come from the CLIENT, not the vsock. So nothing extra
		// to drain here. Move on to bidi copy.

		// Bidi pipe. One direction in a goroutine, the other inline. When
		// Bidi pump with HALF-close semantics: when one side stops sending,
		// half-close that direction so the other end can flush trailing
		// output (e.g. shell prompt + last few PTY bytes after the user
		// closes their terminal tab). Full close on either side dropped
		// in-flight output. Both sides are *net.UnixConn / *net.TCPConn
		// (or hijacked TLS conn) and CloseWrite is supported by both.
		halfCloseWrite := func(c net.Conn) {
			if cw, ok := c.(interface{ CloseWrite() error }); ok {
				_ = cw.CloseWrite()
			} else {
				_ = c.Close()
			}
		}
		done := make(chan struct{}, 2)
		go func() {
			_, _ = io.Copy(vsockConn, brw.Reader)
			halfCloseWrite(vsockConn)
			done <- struct{}{}
		}()
		go func() {
			_, _ = io.Copy(clientConn, vsockConn)
			halfCloseWrite(clientConn)
			done <- struct{}{}
		}()
		// Wait for BOTH directions to terminate before returning. Otherwise
		// the deferred vsockConn.Close()/clientConn.Close() at the
		// HandlerFunc tail kicks the survivor mid-stream.
		<-done; <-done
	})

	// /v1/share/<sbx>/<op>?path=...
	//
	// Direct file ops on the per-sandbox virtio-fs share — bypasses vsock
	// entirely. The same dir is mounted in the guest at /mnt/dnah-share, so
	// a PUT here is instantly visible to a process inside the VM and a write
	// from inside the VM is instantly visible to a GET here.
	//
	// ops:
	//   GET    list?path=<rel>             → JSON {entries:[{name,size,is_dir,mode,mtime_ms}]}
	//   GET    stat?path=<rel>             → JSON {size,is_dir,mode,mtime_ms}
	//   GET    get?path=<rel>              → raw bytes
	//   POST   put?path=<rel>              → body = raw bytes
	//   POST   mkdir?path=<rel>            → {}
	//   DELETE delete?path=<rel>           → {}
	//
	// path is always relative to the share root. Empty/"" = share root.
	// We reject any path that, after Clean, escapes the share root (`..`).
	mux.HandleFunc("/v1/share/", func(w http.ResponseWriter, r *http.Request) {
		// Parse /v1/share/<sbx>/<op>
		tail := strings.TrimPrefix(r.URL.Path, "/v1/share/")
		parts := strings.SplitN(tail, "/", 2)
		if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
			http.Error(w, "bad path: expect /v1/share/<sbx>/<op>", http.StatusBadRequest); return
		}
		sandboxID, op := parts[0], parts[1]
		if !strings.HasPrefix(sandboxID, "sbx_") || strings.ContainsAny(sandboxID, "/.") {
			http.Error(w, "bad sandbox id", http.StatusBadRequest); return
		}
		// Method whitelist by op
		methodOK := map[string]string{
			"list": "GET", "stat": "GET", "get": "GET",
			"put": "POST", "mkdir": "POST", "delete": "DELETE",
		}
		want, known := methodOK[op]
		if !known { http.Error(w, "unknown op", http.StatusNotFound); return }
		if r.Method != want {
			w.Header().Set("Allow", want); http.Error(w, "method not allowed", http.StatusMethodNotAllowed); return
		}
		// Auth: same bearer as the other host-agent routes.
		got := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(got, expectedHeader) != 1 {
			http.Error(w, "bad token", http.StatusUnauthorized); return
		}
		// Resolve share root for this sandbox. We don't require the VM to be
		// running — share/ is on disk under the jailDir even when stopped, so
		// out-of-band uploads to a paused sandbox just work.
		shareRoot := filepath.Join(dataRoot, "vms", sandboxID, "share")
		if _, err := os.Stat(shareRoot); err != nil {
			if os.IsNotExist(err) {
				// Lazily create — host-agent might not have spawned the VM
				// (cold-bind to share before first start is a valid pattern).
				if err := os.MkdirAll(shareRoot, 0o775); err != nil {
					http.Error(w, "share root mkdir: "+err.Error(), http.StatusInternalServerError); return
				}
			} else {
				http.Error(w, "share root stat: "+err.Error(), http.StatusInternalServerError); return
			}
		}
		// Resolve and constrain the user-supplied path under shareRoot.
		rel := r.URL.Query().Get("path")
		clean := filepath.Clean("/" + rel)             // forces leading slash + no ..
		full  := filepath.Join(shareRoot, clean)
		if !strings.HasPrefix(full, shareRoot) {        // belt-and-braces traversal check
			http.Error(w, "path escapes share root", http.StatusBadRequest); return
		}

		switch op {
		case "list":
			entries, err := os.ReadDir(full)
			if err != nil { http.Error(w, err.Error(), httpStatusForFsErr(err)); return }
			type ent struct {
				Name    string `json:"name"`
				Size    int64  `json:"size"`
				IsDir   bool   `json:"is_dir"`
				Mode    string `json:"mode"`
				MtimeMs int64  `json:"mtime_ms"`
			}
			out := make([]ent, 0, len(entries))
			for _, e := range entries {
				fi, err := e.Info()
				if err != nil { continue }
				out = append(out, ent{
					Name: e.Name(), Size: fi.Size(), IsDir: fi.IsDir(),
					Mode: fi.Mode().String(), MtimeMs: fi.ModTime().UnixMilli(),
				})
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"entries": out, "path": clean})

		case "stat":
			fi, err := os.Stat(full)
			if err != nil { http.Error(w, err.Error(), httpStatusForFsErr(err)); return }
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"size": fi.Size(), "is_dir": fi.IsDir(),
				"mode": fi.Mode().String(), "mtime_ms": fi.ModTime().UnixMilli(),
			})

		case "get":
			f, err := os.Open(full)
			if err != nil { http.Error(w, err.Error(), httpStatusForFsErr(err)); return }
			defer f.Close()
			fi, _ := f.Stat()
			if fi != nil && fi.IsDir() { http.Error(w, "is a directory", http.StatusBadRequest); return }
			w.Header().Set("Content-Type", "application/octet-stream")
			if fi != nil { w.Header().Set("Content-Length", strconv.FormatInt(fi.Size(), 10)) }
			_, _ = io.Copy(w, f)

		case "put":
			// Ensure parent exists.
			if err := os.MkdirAll(filepath.Dir(full), 0o775); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError); return
			}
			f, err := os.OpenFile(full, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o664)
			if err != nil { http.Error(w, err.Error(), httpStatusForFsErr(err)); return }
			defer f.Close()
			n, err := io.Copy(f, r.Body)
			if err != nil { http.Error(w, err.Error(), http.StatusInternalServerError); return }
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"path": clean, "bytes": n})

		case "mkdir":
			if err := os.MkdirAll(full, 0o775); err != nil {
				http.Error(w, err.Error(), httpStatusForFsErr(err)); return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))

		case "delete":
			// Allow files or empty dirs. Recursive deletes require ?recursive=1
			// so a one-character typo doesn't nuke a whole agent run.
			recursive := r.URL.Query().Get("recursive") == "1"
			var derr error
			if recursive { derr = os.RemoveAll(full) } else { derr = os.Remove(full) }
			if derr != nil { http.Error(w, derr.Error(), httpStatusForFsErr(derr)); return }
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
		}
	})

	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		TLSConfig:         tlsCfg,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       90 * time.Second,
	}
	log.Printf("[vsock-rpc] proxy listening on %s (TLS, bearer-auth, cert=%s)", addr, certFile)
	if err := srv.ListenAndServeTLS(certFile, keyFile); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[vsock-rpc] ListenAndServeTLS: %v", err)
	}
}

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

// dialGuestVsock dials the in-VM agent via Cloud Hypervisor's vsock unix
// socket using the CONNECT <port>\n handshake. Replaces the prior TCP path
// that left invm-agent reachable from anything on the L2 bridge.
//
// Wire (CH vsock socket protocol):
//   host → "CONNECT <port>\n"
//   host ← "OK <peer_port>\n" on success, otherwise the conn closes
// After the OK line, raw bytes flow as a normal duplex stream.
func dialGuestVsock(jailDir string, port int, timeout time.Duration) (net.Conn, error) {
	sockPath := filepath.Join(jailDir, "vsock.sock")
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		// Reset per-iteration error so a stale EOF from the previous attempt
		// doesn't poison the success check on a later attempt — caught us once.
		var iterErr error
		conn, err := net.DialTimeout("unix", sockPath, 1*time.Second)
		if err != nil { lastErr = err; time.Sleep(20 * time.Millisecond); continue }
		conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := fmt.Fprintf(conn, "CONNECT %d\n", port); err != nil {
			conn.Close(); lastErr = err; time.Sleep(20 * time.Millisecond); continue
		}
		hdr := make([]byte, 0, 32)
		buf := make([]byte, 1)
		for {
			n, err := conn.Read(buf)
			if err != nil { iterErr = err; break }
			if n == 0 { continue }
			if buf[0] == '\n' { break }
			hdr = append(hdr, buf[0])
			if len(hdr) > 64 { iterErr = fmt.Errorf("vsock CONNECT reply too long"); break }
		}
		if iterErr == nil && strings.HasPrefix(string(hdr), "OK ") {
			conn.SetDeadline(time.Time{})
			return conn, nil
		}
		conn.Close()
		if iterErr == nil { iterErr = fmt.Errorf("vsock CONNECT got %q", string(hdr)) }
		lastErr = iterErr
		time.Sleep(20 * time.Millisecond)
	}
	return nil, fmt.Errorf("guest vsock %s :%d unreachable after %s: %v", sockPath, port, timeout, lastErr)
}

// dialGuestForSandbox is the sandbox-scoped wrapper: looks up the jail dir
// from the in-memory vms map (or falls back to the dataRoot convention if
// the entry was lost in a host-agent restart) and dials the vsock socket.
func dialGuestForSandbox(sandboxID string, port int, timeout time.Duration) (net.Conn, error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if ok && v.jailDir != "" { jailDir = v.jailDir }
	return dialGuestVsock(jailDir, port, timeout)
}

func waitForGuestReady(sandboxID string, timeout time.Duration) bool {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, timeout)
	if err != nil {
		log.Printf("[host-agent] dial guest %s vsock failed: %v", sandboxID, err)
		return false
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "ping"}); err != nil { return false }
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil { return false }
	return r.OK
}

func guestExec(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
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

// Open one log file and return a single *os.File the caller can use for
// BOTH stdout and stderr. The previous pattern called openLog twice and
// dup'd two FDs that nothing ever closed — every CH spawn leaked 2 FDs
// (eventually EMFILE on a busy host). Go's os/exec keeps the FD alive
// across the child process lifetime; closing here would break stdout
// for the running CH, so we return the handle and let the OS reap it
// when this host-agent process exits / cmd.Wait completes via SetExtraFiles
// inheritance (CH dups the FDs into its own process and the parent's copy
// is closed automatically by the runtime when cmd.Wait returns).
func openLogShared(dir, name string) *os.File {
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

// guestReadyTimeout — how long we'll wait for the in-VM agent on first boot.
// Defaults to 15 s for small templates; bumped via DNAH_GUEST_READY_TIMEOUT_S
// (parsed seconds) for heavy images like Kortix Suna (~13 GB ext4 rootfs, s6
// service supervisor with 30+ start-up units; first cold boot takes 30–60 s).
func guestReadyTimeout() time.Duration {
	if v := os.Getenv("DNAH_GUEST_READY_TIMEOUT_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n < 600 {
			return time.Duration(n) * time.Second
		}
	}
	return 15 * time.Second
}

func hostCapacity() (cpu, ramMb, diskGb int) {
	// Simple: parse /proc/cpuinfo + /proc/meminfo + df
	cpu = func() int {
		b, _ := os.ReadFile("/proc/cpuinfo")
		return strings.Count(string(b), "processor\t:")
	}()
	// Idle sandbox VMs barely touch their vCPU. Default to a 20× overcommit so that
	// burst load (50+ concurrent /sandboxes) doesn't hit "no capacity" 503s on a small
	// host. Override with DNAH_CPU_OVERCOMMIT=N — 1 disables.
	oc := os.Getenv("DNAH_CPU_OVERCOMMIT")
	overcommit := 20
	if oc != "" { if n, err := strconv.Atoi(oc); err == nil && n >= 1 { overcommit = n } }
	cpu *= overcommit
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

// ─────────────── GPU pool ───────────────
//
// At register() we enumerate VFIO-bound GPUs (or read the GPU_PCIS env override).
// startVM with gpus > 0 claims that many free BDFs from the pool; stopVM returns them.

var (
	gpuPoolMu     sync.Mutex
	gpuPool       []string         // detected at startup, set in main via initGPUPool
	gpuInUse      = map[string]string{} // BDF -> sandboxID
	vmGpuAssignmentsMu sync.Mutex
	vmGpuAssignments   = map[string][]string{} // sandboxID -> []BDF
)

func initGPUPool() { gpuPoolMu.Lock(); gpuPool = detectGPUs(); gpuPoolMu.Unlock() }

func claimGPUs(n int) []string {
	gpuPoolMu.Lock(); defer gpuPoolMu.Unlock()
	out := []string{}
	for _, bdf := range gpuPool {
		if _, used := gpuInUse[bdf]; used { continue }
		out = append(out, bdf)
		if len(out) == n { break }
	}
	// Atomic all-or-nothing: previous code returned a partial set of GPUs
	// already marked '<reserving>' in gpuInUse, then the caller's "did we
	// get N?" check ran a separate releaseGPUs(out) — but in the window
	// between the partial mark and the release, a concurrent claim saw
	// those BDFs as in-use and got nothing. Either claim ALL n, or claim
	// NONE so concurrent callers see a consistent view.
	if len(out) < n { return nil }
	for _, bdf := range out { gpuInUse[bdf] = "<reserving>" }
	return out
}

func releaseGPUs(bdfs []string) {
	gpuPoolMu.Lock(); defer gpuPoolMu.Unlock()
	for _, bdf := range bdfs { delete(gpuInUse, bdf) }
}

// detectGPUs returns a list of PCI BDFs (e.g. "0000:01:00.0") for VFIO-bound GPUs.
// Set GPU_PCIS env to a comma-separated list to override (e.g. "0000:01:00.0,0000:02:00.0").
// Otherwise scans /sys/bus/pci/drivers/vfio-pci/ for devices already bound to VFIO.
func detectGPUs() []string {
	if v := os.Getenv("GPU_PCIS"); v != "" {
		out := []string{}
		for _, p := range strings.Split(v, ",") {
			p = strings.TrimSpace(p); if p != "" { out = append(out, p) }
		}
		return out
	}
	entries, err := os.ReadDir("/sys/bus/pci/drivers/vfio-pci")
	if err != nil { return nil }
	out := []string{}
	for _, e := range entries {
		name := e.Name()
		// VFIO bind dirs look like "0000:01:00.0" — 4-2-2.1 BDF format.
		if len(name) == 12 && name[4] == ':' && name[7] == ':' && name[10] == '.' {
			out = append(out, name)
		}
	}
	return out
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
