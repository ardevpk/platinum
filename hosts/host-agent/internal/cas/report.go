package cas

// Report is how this package tells an operator something happened that a log
// line cannot carry far enough.
//
// The CAS layer runs on every host and writes to that host's journal. For most
// of what it does that is right: a slow chunk fetch or a retried PUT is
// per-host noise. Two events are not. Both mean the control-plane sweep took a
// chunk that was still referenced, which is the exact failure the quarantine
// namespace was introduced to make survivable — and the runbook for it says to
// go and grep every host for the words "served from quarantine". Evidence that
// requires an SSH session per host to find is evidence nobody collects.
//
// An injected function rather than a direct call: internal/cas is imported BY
// cmd/host-agent, so it cannot import captureErr back. Same shape the package
// already uses for the warmer's pause predicate and the uploader's I/O-priority
// hook. The default is a no-op so tests and any other importer stay silent
// without arranging anything; cmd/host-agent points it at captureErr at
// startup.
var Report = func(err error, where string, kv map[string]string) {}
