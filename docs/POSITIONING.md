# Where AegentCloud sits

A frank look at the sandbox-cloud landscape and the cases AegentCloud is built for.

## The five-bucket map

Sandbox / remote-execution products tend to land in one of these buckets:

| Bucket | Examples | Isolation primitive | Multi-tenant story |
|---|---|---|---|
| **In-process code interpreters** | Pyodide, JupyterLite, `vm2`, `isolated-vm` | language VM / wasm | none — host process trust |
| **Container sandboxes** | Replit, GitHub Codespaces, Daytona OSS (devcontainer mode) | namespaces + cgroups | trust the kernel |
| **Hardened containers** | gVisor, kata-containers, Sysbox | user-space kernel / nested namespaces | trust user-space syscall reimplementation OR a 2nd kernel |
| **Hosted microVM clouds (managed)** | E2B, Modal sandboxes, Daytona Cloud, Vercel sandboxes, Anthropic Code Execution | Firecracker / CH (their infra) | their problem, you can't see it |
| **Self-host microVM cloud** | **AegentCloud**, Fly Machines (kinda), QEMU-by-hand DIY | Cloud Hypervisor microVMs on your KVM | you own the host, primitives are documented |

AegentCloud is the only thing in bucket 5 you can `git clone` and run on a fresh Ubuntu box in 30 minutes. That's the position.

## Vs the named alternatives

### Vs E2B
- **API shape:** their SDKs work unchanged — `E2B_API_URL=$AEC_API_URL` + `E2B_API_KEY=$AEC_TOKEN`. We accept their `templateID` body and ship `/pause`, `/resume`, `/files/watch`, `/sessions`, `/git/*`.
- **Isolation:** they're Firecracker-on-AWS-Nitro; we're Cloud Hypervisor on stock KVM. Same security class, no managed cloud markup.
- **What we don't do:** their managed multi-region routing, sandbox-marketplace ecosystem. If you want SaaS you keep using E2B.
- **What we add:** virtio-fs share (no GB-of-data-over-vsock), signed Ed25519 snapshots, host fleet you can audit, hot volume attach.

### Vs Daytona (the OSS workspace tool, not Daytona Cloud)
- Different problem class. Daytona OSS gives developers reproducible dev workspaces (devcontainer + ssh + IDE). AegentCloud gives agents ephemeral compute.
- We borrow Daytona's lifecycle vocabulary (`auto_stop_minutes` / `auto_archive_days` / `auto_delete_days`, `type: ephemeral`) because their defaults are sensible and their SDK users can move over without a rewrite.

### Vs Modal
- Modal is a serverless compute platform — you ship Python functions, they run them. AegentCloud is a sandbox cloud — you get a microVM you `exec` into.
- Both are CH-class isolation. Modal is much bigger surface (their Image API, mounts, distributed-functions, GPUs at scale). AegentCloud is the lower-level primitive.
- If your workload is "a function that runs on demand" — use Modal. If it's "an agent that needs a persistent Linux VM with a shell" — AegentCloud.

### Vs Anthropic Code Execution / OpenAI Code Interpreter
- They are the managed in-process bucket. Fine for "run this snippet of Python on this dataframe."
- Not fine for: spinning up your own services, hosting an HTTP server, persistent disk between calls, GPU access, custom Docker images, root inside the VM, anything that touches the network you don't tightly control.
- Use them for the simple case; reach for AegentCloud when you outgrow.

### Vs Fly Machines
- Fly is closest in spirit — bare-metal-ish, microVM per workload, you can stop/start cheaply.
- Fly is a managed platform with a CLI; their core isn't open. AegentCloud is the same primitive served from your own hardware with the control plane in the open.
- Fly has dramatically more polish around networking, regions, anycast. AegentCloud has a Postgres you can `psql` into and a CH process you can `strace`.

### Vs "just run Docker / Kubernetes"
- Containers share the host kernel. A kernel CVE inside one container is potentially a CVE for every container on the box. CH gives you a separate kernel per sandbox.
- If you're never running untrusted code and you control every byte that goes into your containers, this is irrelevant — keep using containers.
- Once you put an LLM or a third party in the loop, the "untrusted code" assumption changes and so does the cost calculus.

## What we're optimised for

1. **Agent workloads.** An LLM that needs to spawn a sandbox, run something, snapshot, fork into N branches, kill the losers, persist the winner.
2. **Self-hosting.** Apache 2.0, single repo, one `01-bootstrap.sh`. No SaaS dependency, no per-sandbox markup, no `aws sts get-caller-identity` chains.
3. **Bulk data.** virtio-fs share for model weights, training shards, agent outputs. Don't make people base64 100 MiB through framed-JSON.
4. **Transparency.** Every shipped feature has a script in [`verify/`](../verify/) and every security claim is backed by a test we run ourselves. The methodology is what we publish, not just the conclusions.
5. **Low latency.** Pool warm-claim in ~14 ms p50. The control plane is a Bun process; a sandbox lifecycle is a Postgres row flip.

## What we're not

1. **A managed cloud.** No SaaS plan. You provision the hardware (Scaleway integration helps), we give you the control plane.
2. **An IDE.** Daytona, Codespaces, Coder — they're great, but they're solving developer ergonomics, not agent compute. We don't ship a VS Code anywhere.
3. **A scheduler at hyperscale.** Single Postgres / single Bun process today. HA is a real roadmap item ([`LIMITATIONS.md`](LIMITATIONS.md)), not done.
4. **A reinvention.** We use Cloud Hypervisor, KVM, virtio-fs, virtiofsd, Linux. The novelty isn't in those primitives, it's in stitching them into a Daytona/E2B-shaped API surface that ships in 30 min on your own metal.

## Use cases we built for

- **AI agent runners.** Spawn-per-task or persistent-per-user; fork to explore branches; snapshot the winning state.
- **Sandboxed code execution for SaaS products.** Replace third-party code-interpreter APIs with infrastructure you own.
- **CI-on-microVMs.** Each job in a fresh VM with a custom Docker template; teardown when done.
- **Workshop / training environments.** Spin up N identical sandboxes from a snapshot; tear them all down at the end of the day.
- **Reproducible workspaces for ML.** Persistent sandbox per researcher; virtio-fs share for the dataset volume; GPU passthrough when needed.

## Use cases we are *not* the answer for

- **Stateless function compute.** You want Modal, Lambda, or Cloudflare Workers.
- **Highly available web apps.** This isn't an app platform. Run your Bun/Node app under a normal orchestrator; use AegentCloud for the per-tenant sandbox compute it spawns.
- **GUI dev environments for humans.** Daytona OSS / Coder / Codespaces are purpose-built for that, with the IDE plumbing we don't ship.

## The honest constraint list

- Single CP / single PG today — HA story is roadmap.
- Cross-CPU-feature snapshot/restore is auto-pinned to the origin host (we don't lie about CPUID compatibility).
- Active TCP sockets break across pause/resume — we restore identity, not network sessions.
- Pool exhaustion is the throughput cliff (~26 sbx/s sustained → ~1 sbx/s on cold spawn).

Full list in [`docs/LIMITATIONS.md`](LIMITATIONS.md). We'd rather ship that list slowly than shorten it with marketing.
