package main

// Uptime heartbeat — the liveness half of alerting (error tracking is the other
// half). The host-agent pings a Better Stack heartbeat URL from every HEALTHY
// poll cycle, throttled to an interval. If the pings stop, Better Stack raises
// an incident.
//
// Why a heartbeat and not just an HTTP uptime check on the CP: the failure that
// has bitten hardest here is the host-agent going quiet — it stops polling, so
// new sandboxes sit in `provisioning` forever, and NOTHING throws. An external
// check on the CP stays green through all of it. A ping tied to a successful
// poll means the signal is "this agent is alive AND reaching the control
// plane"; its absence is exactly the condition we were blind to.
//
// No-op until PT_HEARTBEAT_URL is set.

import (
	"context"
	"net/http"
	"os"
	"sync"
	"time"
)

var (
	heartbeatURL      = os.Getenv("PT_HEARTBEAT_URL")
	heartbeatInterval = heartbeatIntervalFromEnv()
	heartbeatMu       sync.Mutex
	lastHeartbeat     time.Time // monotonic reading; zero = never sent
	heartbeatClient   = &http.Client{Timeout: 5 * time.Second}
)

func heartbeatIntervalFromEnv() time.Duration {
	// Ping cadence. Keep it comfortably under the monitor's expected period so a
	// single dropped ping (transient network) doesn't trip the alarm — the
	// grace/period is configured on the Better Stack side.
	n := parseEnvInt("PT_HEARTBEAT_INTERVAL_S", 30)
	if n < 5 {
		n = 5
	}
	return time.Duration(n) * time.Second
}

func heartbeatEnabled() bool { return heartbeatURL != "" }

// maybeHeartbeat fires at most once per interval, and only when called from a
// healthy poll cycle. Non-blocking: the ping runs in its own goroutine and a
// failed ping is intentionally ignored — the miss is what the monitor alerts
// on, and blocking the poll loop on a slow ping would be self-defeating.
func maybeHeartbeat(ctx context.Context) {
	if heartbeatURL == "" {
		return
	}
	// Throttle on the MONOTONIC clock (time.Since), not wall time — an NTP step
	// backward must not suppress pings and trip the very alarm this feeds.
	heartbeatMu.Lock()
	if !lastHeartbeat.IsZero() && time.Since(lastHeartbeat) < heartbeatInterval {
		heartbeatMu.Unlock()
		return
	}
	lastHeartbeat = time.Now()
	heartbeatMu.Unlock()
	go func() {
		c, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(c, http.MethodGet, heartbeatURL, nil)
		if err != nil {
			return
		}
		resp, err := heartbeatClient.Do(req)
		if err != nil {
			return
		}
		_ = resp.Body.Close()
	}()
}
