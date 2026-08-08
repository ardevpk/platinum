# Guest process + upgrade protocol (v1)

Wire contract for the managed-process and agent-upgrade verbs on the invm-agent
vsock channel (`AF_VSOCK :18047`). Additive only: every verb here is new, and an
agent that predates them answers `unknown op: <verb>`, which callers MUST treat
as "this guest is too old for managed processes" rather than an error.

## Compatibility discipline

There is no handshake. Capability discovery is one round trip:

    {"op":"agent_info"}  ->  {"ok":true,"agent_version":"...","caps":["proc","upgrade",...]}

Old agents answer `{"ok":false,"error":"unknown op: agent_info"}`. That negative
answer IS the version signal: no `agent_info` means no `proc_*`, no `agent_upgrade`.
Callers cache the result per boot, never per host.

`caps` is an unordered set of coarse feature tags, not a version number. Add tags,
never remove or repurpose them.

## Managed processes

A managed process outlives the RPC connection that started it. It is owned by the
agent's registry, not by a socket. This is the whole point: `exec` SIGKILLs its
process group on return, so nothing survives; a managed process survives until it
exits, is signalled, or the VM stops.

Handles are opaque strings (`p_<16 hex>`), unique per agent boot. They are stable
across an `agent_upgrade` handover.

### `proc_start`

    req:  {"op":"proc_start","cmd":["python","-m","http.server","8000"],
           "cwd":"/workspace","env":["FOO=bar"],"pty":false,"cols":80,"rows":24,
           "timeout_ms":0}
    resp: {"ok":true,"handle":"p_a1b2...","pid":142}

- `cmd` required, non-empty. argv, NOT a shell string. Wrap in `sh -lc` yourself.
- `cwd` optional, defaults to `/`. Must exist, else `ok:false`.
- `env` optional, appended to the agent's environ (`KEY=VALUE` form).
- `pty:true` allocates a PTY. stdout and stderr are then inherently merged: all
  output arrives on the stdout stream and `stderr` is always empty.
- `timeout_ms` 0 (default) means no timeout: the process runs until it exits or is
  signalled. >0 arms a deadline, after which the group is SIGKILLed and the record
  is marked `timed_out`.
- The process is started in its OWN process group (`Setpgid`) so signals can reach
  the whole tree, and is explicitly NOT killed when the RPC returns.

Rejected with `ok:false` when the registry is full (`max_procs`, default 64). Exited
records are garbage-collected first, so a full registry means 64 genuinely-running
processes.

### `proc_list`

    resp: {"ok":true,"procs":[{"handle":"p_...","pid":142,"cmd":["python","..."],
            "started_at":1754650000,"running":true,"exit_code":0,"exited_at":0,
            "pty":false,"timed_out":false,"stdout_len":4096,"stderr_len":0}]}

`exit_code` is meaningless while `running` is true. Includes exited-but-not-yet-GC'd
records so a caller that missed the exit can still collect the status and final logs.

### `proc_logs`

Reconnectable, offset-addressed read. This is what makes a dropped connection
recoverable.

    req:  {"op":"proc_logs","handle":"p_...","offset":0,"stderr_offset":0,"limit":65536}
    resp: {"ok":true,"stdout":"<base64>","stderr":"<base64>",
           "stdout_offset":4096,"stderr_offset":0,
           "stdout_dropped":0,"stderr_dropped":0,
           "running":true,"exit_code":0}

- `offset`/`stderr_offset` are ABSOLUTE byte counts since process start, not buffer
  positions. Pass back the `*_offset` from the previous reply to continue exactly
  where you left off.
- Payloads are **base64**. Process output is arbitrary bytes; the legacy `exec` verb
  returns it as a JSON string, which silently mangles non-UTF-8 through U+FFFD
  replacement. Managed processes do not repeat that mistake.
- `*_dropped` is the count of bytes that were evicted from the ring buffer before
  the caller read them. Non-zero means the caller fell behind and there is a hole:
  the returned data starts at `offset + dropped`. Callers should surface this rather
  than silently concatenate across the gap.
- Ring buffers are bounded (default 256 KiB per stream, `PT_PROC_BUF_BYTES`). A slow
  reader costs bytes, never guest memory.
- `limit` caps bytes returned per stream (default 64 KiB, hard max 4 MiB).

### `proc_stdin`

    req:  {"op":"proc_stdin","handle":"p_...","data":"<base64>","close_stdin":false}
    resp: {"ok":true,"written":12}

`close_stdin:true` closes the pipe after writing `data` (which may be empty), which
is how you get an EOF-terminated reader to finish. Writing after close is `ok:false`.
In PTY mode the bytes go to the PTY master, so this is also how you deliver
keystrokes and control characters.

### `proc_signal`

    req:  {"op":"proc_signal","handle":"p_...","signal":15,"group":true}
    resp: {"ok":true}

`signal` is a numeric signal. `group:true` (default) sends to the whole process
group, which is what actually stops a shell that spawned children; `group:false`
targets only the direct child. Signalling an exited process is `ok:false` with
`error:"process not running"`.

### `proc_kill`

    req:  {"op":"proc_kill","handle":"p_..."}

SIGKILL to the group, then the record is retained (not deleted) so the caller can
still read final logs and the exit code.

### `proc_resize`

    req:  {"op":"proc_resize","handle":"p_...","cols":120,"rows":40}

PTY-mode processes only; `ok:false` otherwise. The legacy `pty` op hardcodes 80x24
with no resize path — this is the fix.

### `proc_wait`

    req:  {"op":"proc_wait","handle":"p_...","timeout_ms":30000}
    resp: {"ok":true,"running":false,"exit_code":0,"timed_out":false}

Blocks until exit or `timeout_ms`. `timed_out:true` means the WAIT timed out, not
that the process did; the process is left running. Capped at 300s to stay under the
host's vsock deadline.

### Lifecycle and retention

Exited records are retained for `PT_PROC_RETAIN_SEC` (default 600s) so a caller that
reconnects after the process finished still gets the exit code and tail. After that a
janitor GCs them. `proc_list` and `proc_logs` work throughout the retention window.

Managed processes survive pause/resume for free: the registry lives in guest memory,
which is exactly what the memory snapshot captures.

## Agent upgrade

### `agent_upgrade`

    req:  {"op":"agent_upgrade","path":"/tmp/invm-agent.new","sha256":"<hex>"}
    resp: {"ok":true,"agent_version":"<new>"}   (sent BEFORE the handover)

Replaces the running agent in place via `execve(2)`, preserving the vsock listener
and every managed process, including their output ring buffers.

Sequence:

1. Caller stages the new binary with `write_file` to a temp path on the same
   filesystem as the installed agent. It MUST NOT write directly over the running
   binary: that returns `ETXTBSY`.
2. `agent_upgrade` verifies the SHA-256 matches `sha256`, that the file is a valid
   ELF, and that `<path> --version` runs and prints a version. A binary that fails
   any check is rejected and the running agent is untouched.
3. `rename(2)` over the installed path. Atomic, same filesystem.
4. State is serialized: registry records, ring buffer contents, and the file
   descriptor numbers of the listener and every managed process's pipes/PTY. The
   `FD_CLOEXEC` flag is cleared on each so they survive the exec.
5. `syscall.Exec` the installed path with `PT_AGENT_HANDOFF=<state path>` in the
   environment.

Because this is `execve` and not a restart, the process keeps its PID, keeps its
children (so it is still their parent and can still reap them), and keeps its open
file descriptors. Two consequences worth stating plainly:

- **It works when the agent is PID 1.** Basic rootfs images `exec` the agent as PID 1,
  where a kill/restart would panic the kernel. `execve` in place is the only upgrade
  mechanism that is safe there, and it is safe there.
- **In-flight RPCs on other connections are lost.** Their sockets close with the exec.
  Managed processes are unaffected. Callers should not upgrade while an `exec` they
  care about is in flight.

Adopted processes are reaped with a targeted `wait4(pid)` rather than Go's
`exec.Cmd.Wait`, since the new image has no `exec.Cmd` for a process it did not
start. A targeted wait does not steal exit statuses from concurrent `exec`/`pty`
calls the way a global `wait4(-1)` reaper would.

### `agent_info`

    resp: {"ok":true,"agent_version":"...","caps":["proc","upgrade","resize"],
           "pid":1,"uptime_sec":8123,"proc_count":3}

Cheap, side-effect free, and the capability probe described at the top.

## Reserved response fields

`handle`, `pid`, `procs`, `stdout_offset`, `stderr_offset`, `stdout_dropped`,
`stderr_dropped`, `running`, `written`, `agent_version`, `caps`, `uptime_sec`,
`proc_count`. All `omitempty`, so no existing reply changes shape.
