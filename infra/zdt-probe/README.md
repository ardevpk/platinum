# zdt-probe — user-POV zero-downtime measurer

Measures a sandbox's availability FROM THE USER's network path (external →
Caddy → CP → host edge → VM) across an event (host-agent restart, drain, future
live migration). Methodology mirrors vMotion/k8s zero-downtime validation:
constant-rate concurrent load + error classification + latency distribution +
MAX inter-success gap (the user-perceived stall) + a fresh-connection prober +
(optional) a held in-flight stream for connection-survival.

    go build -o zdt main.go
    ./zdt -url https://<port>-<shortid>.sbx.platinum.dev -rate 100 -dur 70s [-stream]

Proven 2026-06-14: a host VERSION UPDATE (host-agent restart) = 0 downtime —
6,997/6,997 OK through the restart on an 8GB kortix VM, max gap 26ms.
