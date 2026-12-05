# sfs-perf ab-durability-node

client git:de7a4fd7e307, metad git:de7a4fd7e307+fdb7.3.81; RTT A->B rtt min/avg/max/mdev = 0.056/0.093/0.416/0.077 ms

| section | metric | median | min | max | n | local disk |
|---|---|---|---|---|---|---|
| seqwrite | 1x_mib_s | 748 | 748 | 748 | 1 |  |
| seqwrite | 1x_close_s | 0.00 | 0.00 | 0.00 | 1 |  |
| seqwrite | 1x_fsync_s | 1.01 | 1.01 | 1.01 | 1 |  |
| seqwrite | 1x_write_s | 0.36 | 0.36 | 0.36 | 1 |  |
| seqwrite | 4x_mib_s | 392 | 392 | 392 | 1 |  |
| seqwrite | 4x_close_s | 0.00 | 0.00 | 0.00 | 1 |  |
| fsync | fsync_n | 576 | 576 | 576 | 1 |  |
| fsync | fsync_p50_ms | 23.4 | 23.4 | 23.4 | 1 |  |
| fsync | fsync_p95_ms | 38.2 | 38.2 | 38.2 | 1 |  |
| fsync | fsync_p99_ms | 58.1 | 58.1 | 58.1 | 1 |  |
| fsync | osync_n | 540 | 540 | 540 | 1 |  |
| fsync | osync_p50_ms | 25.4 | 25.4 | 25.4 | 1 |  |
| fsync | osync_p95_ms | 46.3 | 46.3 | 46.3 | 1 |  |
| fsync | osync_p99_ms | 59.4 | 59.4 | 59.4 | 1 |  |
