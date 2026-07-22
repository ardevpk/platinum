// Package recovery holds the pure decision logic used when the host-agent
// rebuilds its in-memory VM map after a restart.
//
// It exists as its own package for one reason: cmd/host-agent does not build
// on darwin (syscall.Stat_t.Atim), so nothing in it can be unit-tested on a
// developer Mac. Everything here is OS-independent (no os, os/exec or syscall
// imports) and therefore runs under `go test ./internal/...` everywhere.
//
// The rule this package encodes: a failed `ch-remote info` probe is NOT proof
// that a VM is dead. The only proof of death is the absence of a live
// cloud-hypervisor process bound to the VM's api.sock. Nothing here looks at
// the probe's error class, and that is deliberate: the failure observed in
// production was a transient non-timeout exit 1 on a perfectly healthy VM.
package recovery

import (
	"fmt"
	"strconv"
	"strings"
)

// Action is what recovery should do with a sandbox whose probe failed.
type Action int

const (
	// RemoveSock: no live hypervisor owns the socket, so the VM really is
	// gone. Delete the stale api.sock, exactly as recovery always did.
	// Keeping the socket around would be actively harmful: pauseAndSave
	// reads its ABSENCE as "already stopped" and its PRESENCE as "wedged
	// VMM, force-kill it".
	RemoveSock Action = iota
	// ForceKill: a hypervisor is alive but the jail carries a deliberate-stop
	// marker, so this is a botched pause, not a healthy VM. Its ghost process
	// holds the rootfs flock and would break the next resume with
	// AlreadyLocked, so it has to go.
	ForceKill
	// Hold: a hypervisor is alive and there is no stop marker. The VM is
	// running. Keep everything and re-probe in the background.
	Hold
)

func (a Action) String() string {
	switch a {
	case RemoveSock:
		return "remove-sock"
	case ForceKill:
		return "force-kill"
	case Hold:
		return "hold"
	}
	return "unknown"
}

// FailureAction is the whole decision table for a failed recovery probe.
// Note what it does not take as an argument: the error. That is the point.
func FailureAction(pidAlive, stopMetaPresent bool) Action {
	if !pidAlive {
		return RemoveSock
	}
	if stopMetaPresent {
		return ForceKill
	}
	return Hold
}

// PendingExpired reports whether a held VM has been re-probed enough times
// that we should stop believing it will ever answer.
func PendingExpired(attempts, maxAttempts int) bool { return attempts >= maxAttempts }

// ParseCHArgvTapIP recovers the TAP name and the guest IP from a
// cloud-hypervisor process's raw /proc/<pid>/cmdline (NUL-separated argv).
// The tokens the launcher bakes in are:
//
//	--net      tap=pt-tap-<cid>,mac=<mac>[,...]
//	--cmdline  console=ttyS0 pt_ip=10.42.X.Y ...
//
// Either return value is "" when the corresponding token is absent, and the
// function never panics on truncated or garbage input.
func ParseCHArgvTapIP(cmdline string) (tap, ip string) {
	for _, tok := range strings.Split(cmdline, "\x00") {
		if strings.HasPrefix(tok, "tap=") {
			// tap=pt-tap-123,mac=... -> take up to the first comma
			tap = strings.SplitN(strings.TrimPrefix(tok, "tap="), ",", 2)[0]
		}
		// pt_ip lives inside the space-joined --cmdline token
		for _, field := range strings.Fields(tok) {
			if strings.HasPrefix(field, "pt_ip=") {
				ip = strings.TrimPrefix(field, "pt_ip=")
			}
		}
	}
	return tap, ip
}

// IPOct encodes "10.42.HI.LO" as (HI<<8)|LO, the slot key used by the IP pool.
// ok is false for anything that is not an address in the pool's /16.
func IPOct(ip string) (int, bool) {
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n != 2 {
		return 0, false
	}
	if hi < 0 || hi > 255 || lo < 0 || lo > 255 {
		return 0, false
	}
	// Trailing junk ("10.42.1.2.3", "10.42.1.2x") must not be accepted:
	// Sscanf stops at the first non-digit and reports a clean match.
	if ip != fmt.Sprintf("10.42.%d.%d", hi, lo) {
		return 0, false
	}
	return (hi << 8) | lo, true
}

// MACToOctets extracts the last two octets of a "02:42:00:00:HI:LO" MAC,
// which is how the launcher smuggles the guest IP through to a restarted
// agent. Returns an error rather than panicking on a short or malformed
// string: this runs inside the recovery goroutine, which has no panic guard,
// so an unchecked slice index there takes the whole agent down.
func MACToOctets(mac string) (hi, lo int, err error) {
	parts := strings.Split(mac, ":")
	if len(parts) != 6 {
		return 0, 0, fmt.Errorf("malformed mac %q", mac)
	}
	h, serr := strconv.ParseUint(parts[4], 16, 8)
	if serr != nil {
		return 0, 0, fmt.Errorf("mac parse hi from %q: %w", mac, serr)
	}
	l, serr := strconv.ParseUint(parts[5], 16, 8)
	if serr != nil {
		return 0, 0, fmt.Errorf("mac parse lo from %q: %w", mac, serr)
	}
	return int(h), int(l), nil
}
