// In-VM agent — runs as PID 1 (or invoked by /sbin/dnah-init) inside the guest.
// Listens on AF_VSOCK port 8000, handles ping/exec/file ops from the host agent.

package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"time"

	"github.com/creack/pty"
)

// Reserved high port for the in-VM agent control channel.
// Docs: customer code MUST NOT bind to this port (will collide with the agent).
const guestPort = 18047

type req struct {
	Op        string   `json:"op"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
}
type resp struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error,omitempty"`
}

func main() {
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	if os.Getenv("PATH") == "" {
		os.Setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	}
	addr := fmt.Sprintf("0.0.0.0:%d", guestPort)
	log.Printf("[invm-agent] starting, listening on tcp %s (PATH=%s)", addr, os.Getenv("PATH"))

	// Retry listen until eth0 is up (dnah-init may still be configuring it)
	var l net.Listener
	for tries := 0; tries < 40; tries++ {
		var err error
		l, err = net.Listen("tcp", addr)
		if err == nil { break }
		log.Printf("[invm-agent] listen retry %d: %v", tries, err)
		time.Sleep(250 * time.Millisecond)
		if tries == 39 { log.Fatalf("listen: %v", err) }
	}
	defer l.Close()
	log.Printf("[invm-agent] ready")

	for {
		c, err := l.Accept()
		if err != nil {
			log.Printf("[invm-agent] accept: %v", err)
			continue
		}
		go handle(c)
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
		// pty mode hijacks the connection — after handshake reply, raw bytes flow.
		if r.Op == "pty" {
			handlePTY(c, r)
			return
		}
		var out resp
		switch r.Op {
		case "ping": out = resp{OK: true}
		case "exec": out = doExec(r.Cmd, r.TimeoutMs)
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

func doExec(args []string, timeoutMs int) resp {
	if len(args) == 0 { return resp{OK: false, Error: "empty cmd"} }
	if timeoutMs == 0 { timeoutMs = 30000 }
	cmd := exec.Command(args[0], args[1:]...)
	type capture struct{ b []byte }
	var so, se capture
	cmd.Stdout = writerFunc(func(p []byte) (int, error) { so.b = append(so.b, p...); return len(p), nil })
	cmd.Stderr = writerFunc(func(p []byte) (int, error) { se.b = append(se.b, p...); return len(p), nil })
	done := make(chan error, 1)
	if err := cmd.Start(); err != nil { return resp{OK: false, Error: err.Error()} }
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		exit := 0
		if ee, ok := err.(*exec.ExitError); ok { exit = ee.ExitCode() } else if err != nil { exit = -1 }
		return resp{OK: true, Stdout: string(so.b), Stderr: string(se.b), ExitCode: exit}
	case <-time.After(time.Duration(timeoutMs) * time.Millisecond):
		_ = cmd.Process.Kill()
		return resp{OK: false, Error: "timeout", Stdout: string(so.b), Stderr: string(se.b)}
	}
}

type writerFunc func([]byte) (int, error)
func (w writerFunc) Write(p []byte) (int, error) { return w(p) }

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
