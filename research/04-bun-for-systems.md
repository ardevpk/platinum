# Bun for Systems: A Critical Assessment for DaytoNah

**Author:** Engineering research
**Date:** 2026-05-11
**Audience:** Engineering lead pushing "Bun everywhere" for the DaytoNah sandbox cloud
**Scope:** Edge proxy, control plane, host agent, in-VM agent, CLI/SDK on Scaleway bare metal + Firecracker microVMs

---

## TL;DR

Bun is genuinely fast and the developer experience is excellent. As of May 2026 it is on v1.3.13, owned by Anthropic since December 2025, and it has objectively closed the production-readiness gap with Node. For HTTP APIs, edge ingress with TLS termination, CLIs, and ORM-backed services, Bun is a defensible default and in many cases a better one than Node.

But the DaytoNah architecture has two components that punch hard against Bun's weak spots:

1. **The host agent** does Linux-flavored things (TAP/bridge management, ioctls, AF_VSOCK, supervising hundreds of long-lived child processes for weeks at a time). Bun's FFI works, but you will be writing thin wrappers around `socket(2)`, `ioctl(2)`, and `posix_spawn(3)` in TypeScript, with a runtime that as recently as April 2026 was still shipping memory-leak fixes for long-running processes. ([The Register, Apr 2026](https://www.theregister.com/2026/04/21/anthropics_bun_1113_released_with_memory_fixes/))
2. **The in-VM agent** must be tiny. `bun build --compile` produces ~50–100 MB binaries because it bundles the whole runtime. ([oven-sh/bun#5854](https://github.com/oven-sh/bun/issues/5854), [oven-sh/bun discussion #2354](https://github.com/oven-sh/bun/discussions/2354)) Your 5 MB target is impossible with Bun. Period.

Recommendation up front: **Bun for the edge proxy, control plane API, and CLI/SDK. Go for the host agent and the in-VM agent.** Don't relitigate this with the boss; show him the binary size table and the memory-leak issue tracker, and he'll agree.

---

## 1. Bun's runtime maturity in 2026

The current stable line is 1.3.x; v1.3.13 shipped in late April 2026, which means Bun is well past the "is it real" question. ([Bun releases](https://github.com/oven-sh/bun/releases), [Bun v1.3.13](https://bun.com/blog/bun-v1.3.13)) Anthropic's December 2025 acquisition has produced visible engineering investment: 1.3.10 added a faster event loop, 1.3.12 added cgroup-aware parallelism on Linux and async stack traces, 1.3.13 cut tarball install memory by 17x and source-map memory by 8x. ([Anthropic acquires Bun](https://www.anthropic.com/news/anthropic-acquires-bun-as-claude-code-reaches-usd1b-milestone)) The runtime is now driving Anthropic's own Claude Code CLI, which crossed $2.5B ARR in February 2026 — that's a meaningful signal that Anthropic has skin in the game on long-running CLI processes.

What's solid:
- HTTP/1.1 and WebSocket server (`Bun.serve`) — native Zig/C++ on uWebSockets internals, well-exercised. ([oven-sh/bun#8643](https://github.com/oven-sh/bun/issues/8643))
- Bundler / transpiler / test runner.
- `bun install` and the package manager.
- `Bun.spawn` for child processes.
- `Bun.sql` (Postgres/MySQL/SQLite) since 1.2 / 1.3 unified API. ([Bun SQL docs](https://bun.com/docs/runtime/sql))
- Node compat for the common npm middle-of-the-bell-curve (Express, Fastify, Hono, Drizzle, postgres.js).

What is still rough:
- **Long-running memory.** As of April 2026, Bun 1.1.13 was *still* the memory-fix release: Anthropic shipped Libpas scavenger changes specifically because users complained about RSS growth in long-lived workloads. ([The Register, Apr 2026](https://www.theregister.com/2026/04/21/anthropics_bun_1113_released_with_memory_fixes/), [DevClass, Apr 2026](https://www.devclass.com/ci-cd/2026/04/22/anthropic-bakes-memory-fixes-into-bun-1113-as-developers-complain-of-leaks/5218433)) There are open or recently-closed leak reports against NestJS workloads, Next.js after migration from Node 20, and miscellaneous "RSS climbs to OOM" reports. ([oven-sh/bun#16339](https://github.com/oven-sh/bun/issues/16339), [#17231](https://github.com/oven-sh/bun/issues/17231), [#24216](https://github.com/oven-sh/bun/issues/24216))
- **Node-compat sharp edges.** `node:http` has known proxy bugs (`createConnection` not always called, upgrade-socket cleanup wrong). Multiple PRs are in flight; until they land, anything that depends on `http-proxy`, `node-http-proxy`, `ws`, or vite/express-ws is risky. ([oven-sh/bun#28396](https://github.com/oven-sh/bun/issues/28396))
- **Quality complaints.** The umbrella issue "current state and quality issues" thread (#27664) and the volume of open issues (~5k as of March 2026) indicate that the surface area is still expanding faster than bugs are being closed. The Windows BSOD-class crashes from Claude Code sessions in March 2026 are a useful canary even though we don't run Windows. ([oven-sh/bun#27664](https://github.com/oven-sh/bun/issues/27664), [oven-sh/bun#27692](https://github.com/oven-sh/bun/issues/27692), [oven-sh/bun#27116](https://github.com/oven-sh/bun/issues/27116))
- **34% native-dependency compatibility rate** is a number worth remembering before adopting any package that ships a native addon. ([Last9 / dev.to](https://dev.to/last9/is-bun-production-ready-in-2026-a-practical-assessment-181h))

**Trust for a multi-week-uptime daemon?** For pure JS request/response workloads with disciplined object lifetimes (no giant caches, no closures over bound DB rows, prepared-statement reuse), yes — and we should still run with `--heap-prof` periodically and ship Prometheus RSS alerts. For a host agent that spends weeks holding references to hundreds of subprocess handles, file descriptors, vsock connections, and TAP devices, the leak-history risk is non-trivial. We should plan for periodic graceful restarts (every 24–72h) regardless of language; Bun makes that more important rather than less.

---

## 2. `bun build --compile`

Single-file executable compilation is real and works. ([Bun executables docs](https://bun.com/docs/bundler/executables))

**Targets.** Cross-compilation supports `bun-linux-x64`, `bun-linux-arm64`, `bun-linux-x64-musl`, `bun-linux-arm64-musl`, `bun-darwin-x64`, `bun-darwin-arm64`, `bun-windows-x64`. ([Mamezou cross-compile post](https://developer.mamezou-tech.com/en/blogs/2024/05/20/bun-cross-compile/)) Compiling from macOS to `bun-linux-x64-musl` works and is the path of choice for CI artifacts.

**Binary size — the killer.**
- Hello world on bun-darwin-arm64: **57 MB**. ([oven-sh/bun#5854](https://github.com/oven-sh/bun/issues/5854))
- Trivial HTTP server on macOS: ~51 MB.
- Windows targets: ~100 MB.

The runtime is statically embedded; there is no "minimal runtime" mode despite an open RFC ([oven-sh/bun#14546](https://github.com/oven-sh/bun/issues/14546)). For comparison, a static Go binary doing the same work is typically 5–15 MB; with `-ldflags "-s -w"` and UPX you can push a Go in-VM agent under 4 MB. Rust is similar.

**Runtime features inside compiled binaries:**
- `fetch`, `Bun.spawn`, `bun:sqlite`, `Bun.sql`, `node:net`, FFI: all work.
- Bytecode compilation (`--bytecode`) is supported and reduces cold start, at the cost of larger output and a small RSS bump. ([Bun executables docs](https://bun.com/docs/bundler/executables))
- Cold start of a compiled Bun binary is sub-50 ms on typical hardware (vs. ~300 ms for cold-Node), but with `--bytecode` and compression you can push start back up toward 250 ms. ([Bun blog, deployment guides](https://www.deployhq.com/guides/bun))

**Known issue:** `bun build --compile` for `linux-x64-musl` has historical bugs where the resulting binary behaves like the `bun` CLI rather than invoking the embedded entrypoint when run under Colima/Alpine in some configurations. ([oven-sh/bun#19536](https://github.com/oven-sh/bun/issues/19536), [#14292](https://github.com/oven-sh/bun/issues/14292)) Test on the actual host OS image before committing.

**Verdict.**
- CLI/SDK: fine. 50 MB CLI is annoying but acceptable; we already ship hundreds-of-MB Node CLIs.
- Edge proxy / control plane: irrelevant — they live in containers anyway.
- Host agent: 50 MB is fine on bare metal.
- **In-VM agent: disqualifying.** Your spec says ~5 MB ideal. Bun cannot get within 10x of that.

---

## 3. HTTP / WebSocket performance

`Bun.serve` is a native Zig/C++ HTTP server that exposes a JavaScript API; request parsing, header handling, and response serialization happen in native code before JS runs. ([oven-sh/bun#8643](https://github.com/oven-sh/bun/issues/8643)) Internally it shares heritage with uWebSockets.

**Throughput numbers (May 2025 benchmark suite, hello-world request):** ([SaltyAom/bun-http-framework-benchmark](https://github.com/SaltyAom/bun-http-framework-benchmark), [DEV benchmark Sep 2025](https://dev.to/thelittleprince1218/princejs-vs-hono-vs-express-vs-elysia-benchmarking-the-fastest-bun-frameworks-in-2025-c73))

| Stack | req/s |
|---|---|
| uWebSockets.js (Node) | ~526k |
| Elysia on Bun | ~397k |
| Bun.serve raw | ~367k |
| Hono on Bun | ~254k |
| Fastify 5 (Node) | ~130k |
| Express 5 (Node) | ~78k |

Note: uWebSockets.js wins because it skips Web `Request`/`Response`/`Headers` allocation overhead. For a real reverse proxy that does TLS terminate -> route -> upstream, the difference vanishes into upstream latency.

**WebSockets at scale.** Bun has held ~1.2M concurrent WebSocket connections on a single host vs. ~680K for Node on equivalent hardware, with roughly 40% less RSS per connection. ([Strapi blog 2026](https://strapi.io/blog/bun-vs-nodejs-performance-comparison-guide), [Lemire 2023 benchmark](https://lemire.me/blog/2023/11/25/a-simple-websocket-benchmark-in-javascript-node-js-versus-bun/)) For our 10k concurrent target this is comfortably well within capability.

**TLS reload, SNI, and the catch.** This is where Bun gets uncomfortable for an edge proxy:
- `server.reload()` exists, lets you swap routes without dropping connections, and `await server.stop()` waits for in-flight requests. ([Bun HTTP docs](https://bun.sh/docs/api/http)) Good.
- SNI: `server.addContext()` for static SNI works. **`SNICallback` and `ALPNCallback` are not triggered** in `Bun.serve` as of late 2025/early 2026. ([oven-sh/bun#17842](https://github.com/oven-sh/bun/issues/17842), [#17932](https://github.com/oven-sh/bun/issues/17932), [#14395](https://github.com/oven-sh/bun/issues/14395)) For a sandbox cloud where every sandbox has its own subdomain (`*.sandbox.daytonah.dev`), this is a problem if you want per-sandbox certs. The mitigation is a single wildcard cert plus `addContext()` for any per-customer domains, with a cert-rotation cron that calls `server.reload()`. That works, but it is a constraint, and "I want to dynamically lookup a cert in Postgres on every connection" is not currently possible.
- WebSocket pass-through via `node:http` proxy libs is currently buggy (see #28396). For an edge proxy that has to pass arbitrary WebSocket traffic upstream into a sandbox, you'll either write the proxy logic directly against `Bun.serve` and `Bun.connect` (totally doable, recommended) or wait for those PRs to land.

**SO_REUSEPORT.** `node:cluster` is implemented in Bun and uses SO_REUSEPORT/SO_REUSEADDR for fair load balancing on Linux. ([Bun cluster guide](https://bun.sh/guides/http/cluster), [Bun node:cluster reference](https://bun.com/reference/node/cluster)) Each worker is independent — no primary/worker IPC, no fd passing — which is actually what we want for edge ingress: kill one worker, the kernel re-balances. Use Postgres or Redis for shared state.

**Verdict.** Bun.serve is genuinely good enough for an edge HTTPS proxy at our scale (10k+ conns/host). The TLS-callback gap is the only real wart and it's manageable. p99 will be excellent for static cert workloads; per-sandbox dynamic-cert workloads need either the wildcard pattern or you reach for Pingora (see §12).

---

## 4. Postgres clients on Bun

The landscape in May 2026:

- **`Bun.sql`** (built-in, since 1.2, unified across PG/MySQL/SQLite/MariaDB in 1.3): tagged-template, prepared statements, connection pooling, fast. **No LISTEN/NOTIFY** as of May 2026 — there's an open feature request from March 2025 ([oven-sh/bun#18214](https://github.com/oven-sh/bun/issues/18214)) and a tracking issue ([oven-sh/bun#15088](https://github.com/oven-sh/bun/issues/15088)). For a control plane that wants pg-as-a-message-bus, this matters.
- **`postgres.js`** (porsager): the gold standard cross-runtime driver, full LISTEN/NOTIFY support, works perfectly on Bun. ([porsager/postgres](https://github.com/porsager/postgres)) Use this for anything that needs notify.
- **`pg` (node-postgres)**: works via Node compat but has historically been the laggy compat target; prefer postgres.js.
- **drizzle-orm**: works on both `Bun.sql` and `postgres.js` underlying drivers. ([Drizzle Bun SQL](https://orm.drizzle.team/docs/connect-bun-sql)) ORM overhead is ~0.04% of request time at worst per recent benchmarks. ([PkgPulse 2026 Postgres stack guide](https://www.pkgpulse.com/guides/bun-sql-vs-postgres-js-vs-drizzle-postgres-stack-2026))

**Recommendation for control plane:** Drizzle ORM with the `postgres.js` driver. We get LISTEN/NOTIFY, prepared statements via Drizzle, type safety, and we keep portability if we ever want to move runtimes. Don't go all-in on `Bun.sql` until LISTEN/NOTIFY lands — too much of the natural control-plane design wants pg-pubsub for cache invalidation and host-state propagation.

---

## 5. Process management

`Bun.spawn` is built on `posix_spawn(3)` and is roughly 60% faster than `node:child_process` for spawn-heavy workloads, and ~1.05–1.14x faster under concurrent steady-state. ([Bun spawn docs](https://bun.com/docs/runtime/child-process), [Val Town blog on spawn perf](https://blog.val.town/blog/node-spawn-performance/), [Hussain gist](https://gist.github.com/nazarhussain/38c7c0c782cab065c95c96fe19887387)) Bun keeps the spawn syscall off the main JS thread, which Node still doesn't do well. The API is ergonomic:

```ts
const proc = Bun.spawn(["firecracker", "--api-sock", sock], {
  stdout: "pipe", stderr: "pipe",
  onExit(_, code, signal) { /* ... */ },
});
```

For supervising hundreds of Firecracker processes per host this is fine in raw throughput. Concerns:
- **Long-running supervision** is where you accumulate references. Make sure spawned process objects are dropped, stdout streams are consumed (or `ignore`'d), and you're not capturing `proc` in closures held by an event emitter forever. The Bun GC can't help if your code holds the reference.
- **Signal handling** is via the standard `process.on('SIGTERM', ...)` Node-compat path. Works.
- **stdout/stderr at scale**: pipe handles cost FDs. For ~200 microVMs you're at 400+ FDs just for stdio. Set `stdout: "ignore"` or `stdout: "inherit"` and route Firecracker's logs through systemd-journald instead.

**Verdict.** Spawn ergonomics are better than Node. The risk is not the spawn — it's the long-running reference graph in the supervisor, which is a Bun-runtime stability concern (§1) more than a `Bun.spawn` concern.

---

## 6. Linux syscalls and FFI

Bun's FFI (`bun:ffi`) lets you call any C ABI symbol via libc. ([bun-ffi-gen](https://socket.dev/npm/package/bun-ffi-gen)) You can absolutely:

- Open `AF_NETLINK` sockets via `socket(2)` and send `RTM_NEWLINK` / `RTM_NEWADDR` / `RTM_NEWROUTE` messages directly.
- Open `AF_VSOCK` sockets via `socket(AF_VSOCK, SOCK_STREAM, 0)` and `bind`/`connect` with `sockaddr_vm`.
- Issue `ioctl(2)` for `TUNSETIFF` to create/configure TAP devices.

But you will be hand-rolling structs (`packed struct`-equivalents in JS via `DataView`), handling `errno` via the FFI varargs trick, and managing fds yourself. There is no Node ecosystem package that wraps these — neither for Node nor for Bun — because most JS server software simply does not do this.

**The honest comparison:** in Go you write `unix.Syscall(unix.SYS_IOCTL, fd, TUNSETIFF, uintptr(ptr))` and you're done; the `golang.org/x/sys/unix` package has typed wrappers for everything. In Rust you use `nix` or `rtnetlink`. In Bun you write 80–200 lines of FFI scaffolding per syscall family.

**Practical alternative.** Shell out to `ip link`, `ip tuntap`, `nft` via `Bun.spawn`. This is fine for management-plane work that happens at sandbox-create / sandbox-destroy time (i.e. once per sandbox, not per packet). It is not fine if you need to do thousands of netlink ops per second — but you don't. **For the host agent, shelling out is the right answer regardless of language.** The open question is whether you want Bun managing the shellouts or Go.

**Verdict.** FFI is real but tedious. For the volume of syscall work the host agent does (low rate, high reliability), shelling out to `iproute2` is fine. For vsock, see §7 — that's the one syscall path you cannot shell out, because the agent itself is the long-lived consumer.

---

## 7. vsock support — the critical question

There is **no native AF_VSOCK support** in Bun (or in Node) as of May 2026. Searching across `bun.sh` docs, `oven-sh/bun` issues, and npm yields nothing. Bun's `Bun.Socket`/`node:net` only expose `AF_INET`/`AF_INET6`/`AF_UNIX`. ([Bun Socket API ref](https://bun.com/reference/bun/Socket), [Bun node:net ref](https://bun.com/reference/node/net))

Your options on Bun:

1. **FFI to libc `socket(2)`/`connect(2)`/`read(2)`/`write(2)`.** Define `sockaddr_vm` (16 bytes: `svm_family`, `svm_reserved1`, `svm_port`, `svm_cid`, `svm_zero`), call `socket(AF_VSOCK=40, SOCK_STREAM, 0)`, and drive read/write yourself. This works but you give up Bun's epoll/kqueue integration — your reads will be blocking unless you set O_NONBLOCK and poll yourself, also via FFI. Several hundred lines of code, and you've now reimplemented a small piece of `node:net` in user-land JS for one address family.
2. **Run `socat VSOCK-LISTEN:<port>,fork UNIX-CONNECT:/var/run/agent.sock` on host and have Bun talk to a Unix socket.** Works today. Socat is one extra process per host, well-understood, the bytes are just shuffled. Latency overhead is negligible (microseconds). This is the pragmatic choice if you keep the host agent in Bun.
3. **Write the host agent in Go.** `golang.org/x/sys/unix` and `github.com/mdlayher/vsock` give you native vsock with idiomatic `net.Listener` / `net.Conn` interfaces, and Firecracker's own ecosystem (firecracker-containerd, flintlock) is Go for exactly this reason. ([firecracker-containerd agent](https://pkg.go.dev/github.com/firecracker-microvm/firecracker-containerd/agent))

**The vsock question is the strongest single argument against Bun for the host agent.** It's solvable (option 2 is fine), but it adds a dependency and a process, and you still have the in-VM-agent binary-size problem on the other side of the channel. If both ends are Go, vsock is just `net.Conn`.

---

## 8. Concurrency / parallelism

- `node:worker_threads` is supported in Bun. ([Bun worker_threads ref](https://bun.com/reference/node/worker_threads)) Caveat: stability under "many workers" has been bumpy ([oven-sh/bun#15942](https://github.com/oven-sh/bun/issues/15942)).
- `node:cluster` works on Linux via SO_REUSEPORT (§3). Each worker is a fresh Bun process — no IPC out of the box, use Postgres/Redis.
- 1.3.12 added cgroup-aware parallelism on Linux (concurrency limits respect cgroup CPU quota), which actually matters for containerized control-plane deploys.

**Practical guidance:**
- Edge proxy: 1 Bun process per CPU core via `Bun.serve({ reusePort: true })`, supervised by systemd. Don't bother with `cluster` — let systemd manage them as separate units.
- Control plane API: single process is plenty for "hundreds req/s." Don't over-engineer.
- Host agent: single process; the parallelism is in concurrent `Bun.spawn` Promises and the kernel handling I/O. Workers add complexity and don't help.

---

## 9. Observability

- **OpenTelemetry.** This is still the weakest part of the Bun production story. The standard Node OpenTelemetry SDK auto-instrumentation does not fully work on Bun — there are confirmed gaps in instrumentation hooks. ([oven-sh/bun discussion #7185](https://github.com/oven-sh/bun/discussions/7185)) Manual instrumentation via the `@opentelemetry/api` and `@opentelemetry/sdk-trace-base` packages does work; the auto-instrumentation magic does not. For DaytoNah this means you write spans by hand around DB calls and outbound fetches — not a disaster, but more work than Node + auto-instrumentation. ([OneUptime ElysiaJS+OTel guide, Feb 2026](https://oneuptime.com/blog/post/2026-02-06-instrument-bun-elysiajs-opentelemetry/view))
- **Pino** works on Bun and is the right structured-logging choice. Use `pino-opentelemetry-transport` to bridge logs to your OTel collector. ([SigNoz Pino guide 2026](https://signoz.io/guides/pino-logger/))
- **Profiling.** Bun ships `--cpu-prof` and `--heap-prof` flags that produce standard `.cpuprofile` and `.heapsnapshot` files openable in Chrome DevTools or VS Code. ([Bun benchmarking docs](https://bun.com/docs/project/benchmarking)) `bun --inspect` exposes a WebKit Inspector at `debug.bun.sh`. This is genuinely good — better than the Node debugger UX in 2026.
- **Heap snapshot for leak hunting.** `bun:jsc` exposes `generateHeapSnapshot()`. Do not skip building a periodic snapshot endpoint into your daemons given §1.

---

## 10. Deployment

**Container vs. bare host.** Two reasonable shapes:

- **Edge proxy + control plane:** distroless container (`oven/bun:distroless`), one process per pod (or per systemd unit), `Bun.serve({ reusePort: true })` for the proxy, behind a Scaleway L4 LB or directly on the public IP via `caddy`-equivalent only if you trust Bun.serve enough (§3 says you can). ([Bun distroless Dockerfile](https://github.com/oven-sh/bun/blob/main/dockerhub/distroless/Dockerfile))
- **Host agent:** single binary on bare metal under systemd. No container.

**Systemd unit pattern.**

```ini
[Service]
Type=notify
ExecStart=/usr/local/bin/daytonah-host-agent
Restart=always
RestartSec=2s
KillSignal=SIGTERM
TimeoutStopSec=30
LimitNOFILE=1048576
```

Bun handles SIGTERM correctly via `process.on('SIGTERM', ...)`. ([Bun systemd guide](https://bun.com/docs/guides/ecosystem/systemd)) Pair `await server.stop()` (waits for in-flight) with `LimitNOFILE` raised because you'll burn fds on subprocess pipes and vsock channels.

**Update strategy.**
- Edge proxy: SO_REUSEPORT lets you start the new version, let it bind to the same port alongside the old, then SIGTERM the old. The kernel hands new SYNs to whichever process is still listening; in-flight TCP keeps flowing on the old until it stops. This is the standard zero-downtime pattern and Bun supports it because `node:cluster` does. Pair with `addContext()` cert reload in a SIGHUP handler.
- Control plane API: same pattern, easier — just rolling restart behind the LB.
- Host agent: SIGTERM, drain in-flight Firecracker API calls, exit. New version comes up, reads VM state from a local SQLite file (use `bun:sqlite`) plus the Firecracker API socket inventory under `/run/firecracker/*.sock`. **You must persist VM state outside the agent.**

---

## 11. Honest comparison vs. Go for the host agent

| Dimension | Bun | Go |
|---|---|---|
| Binary size | 50 MB+ (whole runtime embedded) | 5–15 MB static |
| Memory footprint (idle daemon) | 80–150 MB RSS | 10–30 MB RSS |
| Long-running stability | Improving but recent leak fixes (2026); plan periodic restarts | Mature; multi-month uptime is a non-event |
| Syscalls / netlink / ioctl / vsock | FFI scaffolding required | `golang.org/x/sys/unix`, `mdlayher/vsock` give typed APIs |
| Subprocess supervision | `Bun.spawn` ergonomic, fast | `os/exec` mature, well-trodden |
| Firecracker SDK | None official; you write the HTTP-over-Unix-socket client | Official `firecracker-go-sdk` exists |
| TypeScript code reuse with control plane | Yes (shared types) | No (you write Go structs) |
| Hire-ability of devs | Easier (TS) | Easier (Go widely known in infra) |
| Dev iteration speed | Faster (no compile, hot reload) | Compile is fast (sub-second) |
| Cross-compile from macOS | Yes, all targets | Yes, all targets, no fuss |

The TypeScript-everywhere argument is real and it has value — being able to share `types/firecracker.ts` between control plane and host agent is genuinely nice. But the host agent is the component where Bun's weaknesses (binary size matters less here, but FFI tedium, runtime stability, and lack of an ecosystem for low-level Linux work all bite) compound. Go's `firecracker-go-sdk` alone saves you a few weeks of work.

**Recommendation: Go for the host agent.** Use protobuf or just JSON over vsock for the agent↔control-plane RPC; generate TS types from the same protos for the control plane.

---

## 12. Honest comparison vs. Rust for the edge proxy

Pingora is the reference Rust answer and it is genuinely in a different league for one specific workload: high-fanout TLS reverse proxy at Cloudflare-scale. The numbers from Cloudflare's own deployment (1/3 the new connections per second vs. their old NGINX-based stack; 99.92% connection reuse vs 87.1%) are striking. ([InfoQ on Pingora](https://www.infoq.com/news/2024/03/cloudflare-open-sources-pingora/), [ISRG River announcement](https://www.memorysafety.org/blog/introducing-river/))

**Should we reach for Pingora for DaytoNah's edge?**

Arguments for Rust + Pingora:
- Memory safety + zero GC for the absolute lowest-jitter p99 you can get in a TLS reverse proxy.
- Battle-tested at Cloudflare scale. Our scale is much smaller.
- Mature `rustls`, mature dynamic SNI via `ResolvesServerCert` trait — no SNICallback gap (§3).
- Tiny static binary.

Arguments against Rust + Pingora:
- We add a second language, ecosystem, build pipeline. Now we have Bun + Go + Rust.
- Pingora is a framework, not a turnkey proxy. You write Rust to glue the routing logic, the per-sandbox cert lookup, the auth check, the vsock-or-TCP upstream dial. That's not a weekend.
- Our scale (10k conns/host) is 3-4 orders of magnitude smaller than what justifies Pingora over a competent uWebSockets-based JS server.
- Bun.serve runs on uWebSockets primitives in Zig/C++; the JS overhead per request is small and predictable. p99 in the low single-digit milliseconds is achievable.

**Recommendation: Bun for the edge proxy, with a clear "we'll port to Pingora if p99 ever becomes a problem" escape hatch.** Build the proxy with a thin abstraction layer (route table, cert lookup, upstream dialer) so the port is mechanical. Don't pre-emptively pay the Rust tax for performance you won't measure.

If — and only if — the per-sandbox dynamic SNI requirement becomes load-bearing (and Bun's `SNICallback` gap doesn't get fixed), revisit. There's a Rust path of least resistance: `rustls` + `tokio` + `hyper` rolled by hand, which is also the path River and Proksi took. ([Proksi crate](https://crates.io/crates/proksi/0.3.31))

---

## Final recommendation table

| Component | Language | One-line justification |
|---|---|---|
| Edge HTTPS reverse proxy | **Bun** | `Bun.serve` + uWebSockets internals handle 10k conns easily; `SO_REUSEPORT` reload works; the only wart (dynamic SNI callback) has a wildcard-cert workaround |
| Control plane API | **Bun** | REST + WebSocket + Postgres is Bun's sweet spot; Drizzle + postgres.js + Bun.serve is the obvious 2026 stack |
| Host agent | **Go** | vsock is native, `firecracker-go-sdk` exists, multi-week-uptime daemons are Go's home turf, TAP/netlink/ioctl have typed wrappers — none of which is true in Bun |
| In-VM agent | **Go** | 5 MB target is impossible in Bun (50 MB minimum); Go static-musl binary fits with 1 MB to spare; vsock is native |
| CLI / SDK (npm package) | **TypeScript on Bun** | Bundle with `bun build`, publish to npm; users on Node can still consume it |
| CLI / SDK (single binary) | **Bun (`bun build --compile`)** | 50 MB CLI is acceptable; cross-compile from macOS to linux-x64-musl works; cold start <50 ms |

The boss wants Bun-everywhere. He gets Bun for **3 of the 5 components plus the SDK** — which is, honestly, more "Bun for systems" than most teams would attempt in 2026 and is a defensible bet given Anthropic's investment and the v1.3 trajectory. The two exceptions are not stylistic preferences; they are forced by physical constraints (binary size for the in-VM agent) and ecosystem reality (vsock + Firecracker tooling for the host agent). Hold the line on those two.

---

## Sources

- [Bun — A fast all-in-one JavaScript runtime](https://bun.com/)
- [Bun releases (oven-sh/bun)](https://github.com/oven-sh/bun/releases)
- [Bun v1.3.13 release notes](https://bun.com/blog/bun-v1.3.13)
- [Bun v1.2 — Bun.sql announcement](https://bun.sh/blog/bun-v1.2)
- [Anthropic acquires Bun (Dec 2025)](https://www.anthropic.com/news/anthropic-acquires-bun-as-claude-code-reaches-usd1b-milestone)
- [Bun joins Anthropic — official Bun blog](https://bun.com/blog/bun-joins-anthropic)
- ["Real maturity problems": developer reaction to Bun + Anthropic — The New Stack](https://thenewstack.io/bun-developers-complaints-anthropic/)
- [The Register: Anthropic bakes memory fixes into Bun 1.1.13 (Apr 2026)](https://www.theregister.com/2026/04/21/anthropics_bun_1113_released_with_memory_fixes/)
- [DevClass: Bun 1.1.13 released with memory fixes (Apr 2026)](https://www.devclass.com/ci-cd/2026/04/22/anthropic-bakes-memory-fixes-into-bun-1113-as-developers-complain-of-leaks/5218433)
- [Is Bun Production-Ready in 2026? — Last9 / dev.to](https://dev.to/last9/is-bun-production-ready-in-2026-a-practical-assessment-181h)
- [Bun vs Node.js in 2026: Benchmarks & Migration Guide — Strapi](https://strapi.io/blog/bun-vs-nodejs-performance-comparison-guide)
- [Bun memory leak issue — oven-sh/bun#16339](https://github.com/oven-sh/bun/issues/16339)
- [Possible memory leak — oven-sh/bun#16503](https://github.com/oven-sh/bun/issues/16503)
- [Bun memory leak with NestJS — oven-sh/bun#24216](https://github.com/oven-sh/bun/issues/24216)
- [Memory leak — oven-sh/bun#17231](https://github.com/oven-sh/bun/issues/17231)
- [State of Bun quality issues — oven-sh/bun#27664](https://github.com/oven-sh/bun/issues/27664)
- [Bun BSOD on Windows from Claude Code — oven-sh/bun#27692](https://github.com/oven-sh/bun/issues/27692)
- [Bun panic on Windows v1.3.10 — oven-sh/bun#27116](https://github.com/oven-sh/bun/issues/27116)
- [Bun single-file executable docs](https://bun.com/docs/bundler/executables)
- [Bun cross-compilation — Mamezou Developer Portal](https://developer.mamezou-tech.com/en/blogs/2024/05/20/bun-cross-compile/)
- [`bun build --compile` size issue — oven-sh/bun#5854](https://github.com/oven-sh/bun/issues/5854)
- [Minimal runtime RFC — oven-sh/bun#14546](https://github.com/oven-sh/bun/issues/14546)
- [musl single-file executable bug — oven-sh/bun#19536](https://github.com/oven-sh/bun/issues/19536)
- [musl arm64 build issue — oven-sh/bun#14292](https://github.com/oven-sh/bun/issues/14292)
- [How to deploy Bun applications to production — OneUptime (Jan 2026)](https://oneuptime.com/blog/post/2026-01-31-bun-production-deployment/view)
- [Bun systemd guide](https://bun.com/docs/guides/ecosystem/systemd)
- [Bun distroless Dockerfile](https://github.com/oven-sh/bun/blob/main/dockerhub/distroless/Dockerfile)
- [Bun.serve vs uWebSockets.js benchmark — oven-sh/bun#8643](https://github.com/oven-sh/bun/issues/8643)
- [Bun HTTP framework benchmark — SaltyAom](https://github.com/SaltyAom/bun-http-framework-benchmark)
- [PrinceJS vs Hono vs Express vs Elysia benchmark — DEV (Sep 2025)](https://dev.to/thelittleprince1218/princejs-vs-hono-vs-express-vs-elysia-benchmarking-the-fastest-bun-frameworks-in-2025-c73)
- [Lemire WebSocket benchmark Node vs Bun (2023)](https://lemire.me/blog/2023/11/25/a-simple-websocket-benchmark-in-javascript-node-js-versus-bun/)
- [Bun cluster module reference](https://bun.com/reference/node/cluster)
- [Bun cluster guide](https://bun.sh/guides/http/cluster)
- [Bun worker_threads reference](https://bun.com/reference/node/worker_threads)
- [Bun many-workers crash — oven-sh/bun#15942](https://github.com/oven-sh/bun/issues/15942)
- [Bun TLS multi-cert discussion #8916](https://github.com/oven-sh/bun/discussions/8916)
- [Dynamic SNI request — oven-sh/bun#14395](https://github.com/oven-sh/bun/issues/14395)
- [SNICallback / ALPNCallback for HTTP2 and Bun.serve — oven-sh/bun#17842](https://github.com/oven-sh/bun/issues/17842)
- [SNICallback not triggered — oven-sh/bun#17932](https://github.com/oven-sh/bun/issues/17932)
- [node:http proxy bugs in Bun — oven-sh/bun#28396](https://github.com/oven-sh/bun/issues/28396)
- [Bun SQL docs](https://bun.com/docs/runtime/sql)
- [Bun.sql tracking issue — oven-sh/bun#15088](https://github.com/oven-sh/bun/issues/15088)
- [Bun.sql LISTEN/NOTIFY request — oven-sh/bun#18214](https://github.com/oven-sh/bun/issues/18214)
- [postgres.js (porsager)](https://github.com/porsager/postgres)
- [Drizzle ORM Bun SQL adapter](https://orm.drizzle.team/docs/connect-bun-sql)
- [Bun.sql vs postgres.js vs Drizzle — PkgPulse 2026](https://www.pkgpulse.com/guides/bun-sql-vs-postgres-js-vs-drizzle-postgres-stack-2026)
- [Bun.spawn docs](https://bun.com/docs/runtime/child-process)
- [Bun.spawn vs node:child_process perf gist](https://gist.github.com/nazarhussain/38c7c0c782cab065c95c96fe19887387)
- [Why is spawning a new process in Node so slow? — Val Town blog](https://blog.val.town/blog/node-spawn-performance/)
- [Bun.Socket reference](https://bun.com/reference/bun/Socket)
- [Bun node:net reference](https://bun.com/reference/node/net)
- [Bun Node.js compatibility docs](https://bun.com/docs/runtime/nodejs-compat)
- [bun-ffi-gen package analysis — Socket.dev](https://socket.dev/npm/package/bun-ffi-gen)
- [vsock manpage (Ubuntu)](https://manpages.ubuntu.com/manpages/focal/man7/vsock.7.html)
- [How to use Linux vsock for fast VM communication — popovicu](https://popovicu.com/posts/how-to-use-linux-vsock-for-fast-vm-communication/)
- [firecracker-containerd agent (Go)](https://pkg.go.dev/github.com/firecracker-microvm/firecracker-containerd/agent)
- [Firecracker FAQ](https://github.com/firecracker-microvm/firecracker/blob/main/FAQ.md)
- [Building static Go binaries on Linux — Eli Bendersky](https://eli.thegreenplace.net/2024/building-static-binaries-with-go-on-linux/)
- [Statically compiled Go programs with cgo + musl — Honnef](https://honnef.co/articles/statically-compiled-go-programs-always-even-with-cgo-using-musl/)
- [Bun — debugging memory leaks blog](https://bun.com/blog/debugging-memory-leaks)
- [Bun benchmarking docs (--cpu-prof, --heap-prof)](https://bun.com/docs/project/benchmarking)
- [OpenTelemetry support discussion — oven-sh/bun#7185](https://github.com/oven-sh/bun/discussions/7185)
- [Instrument Bun + ElysiaJS with OpenTelemetry — OneUptime (Feb 2026)](https://oneuptime.com/blog/post/2026-02-06-instrument-bun-elysiajs-opentelemetry/view)
- [Pino Logger guide 2026 — SigNoz](https://signoz.io/guides/pino-logger/)
- [Cloudflare open-sources Pingora — InfoQ](https://www.infoq.com/news/2024/03/cloudflare-open-sources-pingora/)
- [Introducing River (ISRG / Pingora-based proxy)](https://www.memorysafety.org/blog/introducing-river/)
- [Bun is Production-Ready in 2026 — Tech Insider](https://tech-insider.org/bun-vs-nodejs-2026/)
- [Bun Runtime Production Guide 2026 — byteiota](https://byteiota.com/bun-runtime-production-guide-2026-speed-vs-stability/)
- [State of MicroVM Isolation 2026](https://emirb.github.io/blog/microvm-2026/)
