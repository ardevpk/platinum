package main

// Error tracking for the host-agent.
//
// Ships panics and hand-picked error paths — with the agent version, host id,
// and region attached — to a Sentry-compatible backend (Better Stack, hosted
// Sentry, or GlitchTip; the DSN is vendor-neutral). Shares the PT_SENTRY_DSN
// convention with the control plane, distinguished by service/release tags.
//
// Design mirrors the control-plane layer, adapted to Go/host realities:
//
//   - Panic capture that PRESERVES today's crash behavior. A panic in a
//     background goroutine currently takes the process down (Go has no
//     ambient recovery). guard() reports the panic, flushes, then re-panics —
//     so we gain an alert without silently swallowing a crash that used to be
//     loud. It is NOT a resilience shim; the process still dies as before.
//
//   - A BeforeSend noise filter, because the host-agent's whole job is talking
//     to flaky things: it polls the CP over the network and drives per-guest
//     vsock sockets that come and go as VMs boot/die. context-cancel, EOF,
//     connection-refused and i/o-timeout are the weather, not bugs — dropping
//     them keeps the real panics visible.
//
//   - No-op until PT_SENTRY_DSN is set, so it ships dark and lights up when an
//     operator drops the DSN into host.env.

import (
	"log"
	"os"
	"strings"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

var obsEnabled bool

// Transient transport/lifecycle churn that is expected and self-healing —
// filtered so it never becomes a Sentry "issue". Matched as a substring against
// each exception value and the event message.
var obsNoiseSubstrings = []string{
	"context canceled",
	"context deadline exceeded",
	"connection refused",
	"connection reset",
	"broken pipe",
	"i/o timeout",
	"EOF",
	"no such host",
	"use of closed network connection",
	"TLS handshake timeout",
}

// initObservability wires up error tracking. Safe to call once early in main();
// a no-op (with a one-line log) when PT_SENTRY_DSN is unset. version/hostID/
// region become the release + identifying tags so an error can be traced to a
// specific host running a specific build.
func initObservability(version, hostID, region string) {
	dsn := os.Getenv("PT_SENTRY_DSN")
	if dsn == "" {
		log.Printf("[observability] disabled (PT_SENTRY_DSN not set)")
		return
	}
	env := os.Getenv("PT_SENTRY_ENV")
	if env == "" {
		env = os.Getenv("PT_ENV")
	}
	if env == "" {
		env = "dev"
	}

	if err := sentry.Init(sentry.ClientOptions{
		Dsn:         dsn,
		Environment: env,
		Release:     "host-agent@" + version,
		ServerName:  hostID,
		// Errors/panics only — no perf tracing on a polling agent.
		EnableTracing: false,
		BeforeSend:    obsFilterNoise,
		// PT_SENTRY_DEBUG=1 makes the SDK log every envelope + the ingest
		// response to stderr — the one-liner to prove events actually reach the
		// backend when validating a rollout. Off by default (noisy).
		Debug: os.Getenv("PT_SENTRY_DEBUG") == "1",
	}); err != nil {
		log.Printf("[observability] init failed: %v", err)
		return
	}

	sentry.ConfigureScope(func(scope *sentry.Scope) {
		scope.SetTag("service", "host-agent")
		if region != "" {
			scope.SetTag("region", region)
		}
	})
	obsEnabled = true
	log.Printf("[observability] error tracking on (env=%s, release=host-agent@%s)", env, version)
}

// obsFilterNoise drops expected transport/lifecycle errors before they leave
// the process. Exported behavior is covered by observability_test.go.
func obsFilterNoise(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
	for _, ex := range event.Exception {
		if obsIsNoise(ex.Value) {
			return nil
		}
	}
	if obsIsNoise(event.Message) {
		return nil
	}
	return event
}

func obsIsNoise(s string) bool {
	if s == "" {
		return false
	}
	for _, needle := range obsNoiseSubstrings {
		if strings.Contains(s, needle) {
			return true
		}
	}
	return false
}

// captureErr reports a non-fatal error with a "where" label and optional tags.
// No-op when disabled or err is nil, so call sites stay clean.
func captureErr(err error, where string, kv map[string]string) {
	if !obsEnabled || err == nil {
		return
	}
	hub := sentry.CurrentHub().Clone()
	hub.ConfigureScope(func(scope *sentry.Scope) {
		scope.SetTag("where", where)
		for k, v := range kv {
			scope.SetTag(k, v)
		}
	})
	hub.CaptureException(err)
}

// guard is a deferred panic reporter. Use it as the FIRST statement of every
// background goroutine:  go func() { defer guard("heartbeat"); loop() }()
//
// It reports the panic (tagged with the goroutine name, at fatal level),
// flushes, and then RE-PANICS so the process still crashes exactly as it did
// before this instrumentation existed. It does not make the agent more
// crash-tolerant — only more observable.
func guard(where string) {
	r := recover()
	if r == nil {
		return
	}
	if obsEnabled {
		hub := sentry.CurrentHub().Clone()
		hub.ConfigureScope(func(scope *sentry.Scope) {
			scope.SetTag("goroutine", where)
			scope.SetLevel(sentry.LevelFatal)
		})
		hub.Recover(r)
		sentry.Flush(2 * time.Second)
	}
	log.Printf("[host-agent] panic in %s: %v", where, r)
	panic(r) // re-raise: preserve the original crash semantics
}

// flushObservability drains buffered events. Call on shutdown (deferred in main)
// so an SIGTERM/SIGINT doesn't drop the tail.
func flushObservability() {
	if !obsEnabled {
		return
	}
	sentry.Flush(2 * time.Second)
}
