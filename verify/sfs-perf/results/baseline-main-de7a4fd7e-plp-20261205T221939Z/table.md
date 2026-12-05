# sfs-perf baseline-main-de7a4fd7e-plp

client git:de7a4fd7e307, metad git:de7a4fd7e307+fdb7.3.81; disk profile **plp**; RTT A->B rtt min/avg/max/mdev = 0.109/0.238/0.949/0.212 ms

| section | metric | median | min | max | n | local disk |
|---|---|---|---|---|---|---|
| mount | create_ms | 28.9 | 26.5 | 32.5 | 3 |  |
| mount | cold_ms | 16.4 | 16.2 | 16.5 | 3 |  |
| mount | warm_ms | 9.53 | 8.29 | 9.75 | 3 |  |
| seqwrite | 1x_mib_s | 740 | 196 | 745 | 3 | 3950 |
| seqwrite | 1x_close_s | 0.00 | 0.00 | 0.00 | 3 |  |
| seqwrite | 1x_fsync_s | 1.01 | 1.00 | 4.90 | 3 |  |
| seqwrite | 1x_write_s | 0.36 | 0.32 | 0.39 | 3 |  |
| seqwrite | 4x_mib_s | 320 | 263 | 527 | 3 | 4096 |
| seqwrite | 4x_close_s | 0.00 | 0.00 | 0.00 | 3 |  |
| seqread | cold_s3_mib_s | 374 | 328 | 381 | 3 |  |
| seqread | cold_s3_first_byte_ms | 20.9 | 13.0 | 72.8 | 3 |  |
| seqread | cold_mib_s | 392 | 341 | 397 | 3 | 5332 |
| seqread | cold_first_byte_ms | 15.6 | 15.6 | 372 | 3 |  |
| seqread | warm_mib_s | 4325 | 634 | 4347 | 3 |  |
| seqread | pagecache_mib_s | 15571 | 15205 | 16506 | 3 |  |
| seqread | B_write_1x_mib_s | 259 | 217 | 326 | 3 |  |
| rand | randwrite_iops | 65538 | 63250 | 76855 | 3 | 151083 |
| rand | randwrite_p99_ms | 0.24 | 0.23 | 0.52 | 3 |  |
| rand | randwrite_direct | 1.00 | 1.00 | 1.00 | 3 |  |
| rand | randread_cold_iops | 91730 | 88273 | 93967 | 3 | 218757 |
| rand | randread_p99_ms | 0.19 | 0.19 | 0.26 | 3 |  |
| rand | randread_direct | 1.00 | 1.00 | 1.00 | 3 |  |
| fsync | fsync_n | 2000 | 2000 | 2000 | 3 |  |
| fsync | fsync_p50_ms | 5.96 | 5.96 | 6.44 | 3 | 0.06 |
| fsync | fsync_p95_ms | 7.12 | 7.08 | 9.17 | 3 |  |
| fsync | fsync_p99_ms | 7.74 | 7.61 | 10.6 | 3 | 0.09 |
| fsync | osync_n | 2000 | 2000 | 2000 | 3 |  |
| fsync | osync_p50_ms | 5.96 | 5.90 | 6.06 | 3 | 0.06 |
| fsync | osync_p95_ms | 7.14 | 7.08 | 7.60 | 3 |  |
| fsync | osync_p99_ms | 7.74 | 7.72 | 9.20 | 3 | 0.10 |
| small | write_ops_s | 18519 | 18060 | 18613 | 3 | 49286 |
| small | write_p50_ms | 0.05 | 0.05 | 0.05 | 3 | 0.01 |
| small | write_p99_ms | 0.10 | 0.10 | 0.11 | 3 | 0.19 |
| small | write_s | 0.54 | 0.54 | 0.55 | 3 |  |
| small | stat_warm_s | 0.05 | 0.05 | 0.05 | 3 |  |
| small | find_cold_s | 0.71 | 0.71 | 0.74 | 3 | 0.01 |
| small | stat_after_find_s | 0.04 | 0.04 | 0.05 | 3 |  |
| small | read_cold_ops_s | 1916 | 1702 | 1939 | 3 | 15336 |
| small | read_cold_p50_ms | 0.48 | 0.48 | 0.49 | 3 |  |
| small | read_cold_p99_ms | 0.85 | 0.83 | 2.67 | 3 |  |
| small | read_cold_s | 5.22 | 5.16 | 5.87 | 3 |  |
| small | rm_s | 1.37 | 1.37 | 1.40 | 3 |  |
| small | files_found | 10000 | 10000 | 10000 | 3 |  |
| vis | A_to_B_p50_ms | -0.01 | -0.92 | 0.49 | 3 |  |
| vis | A_to_B_p95_ms | 0.26 | -0.83 | 0.64 | 3 |  |
| vis | B_to_A_p50_ms | 0.20 | -0.36 | 1.04 | 3 |  |
| vis | B_to_A_p95_ms | 1.13 | 0.31 | 10.2 | 3 |  |
| vis | sym_p50_ms | 0.06 | 0.06 | 0.10 | 3 |  |
| vis | sym_p95_ms | 0.29 | 0.15 | 5.43 | 3 |  |
| vis | n | 200 | 200 | 200 | 3 |  |
| agent | git_clone_s | 0.75 | 0.71 | 0.89 | 3 | 0.26 |
| agent | git_status_s | 0.13 | 0.10 | 0.13 | 3 |  |
| agent | git_files | 3320 | 3320 | 3320 | 3 |  |
| agent | sqlite_txns | 3488 | 3368 | 4372 | 3 |  |
| agent | sqlite_txn_s | 29.1 | 28.1 | 36.4 | 3 | 6762 |
| agent | sqlite_p50_ms | 43.0 | 28.4 | 43.1 | 3 | 0.14 |
| agent | sqlite_p99_ms | 45.1 | 34.1 | 47.4 | 3 |  |
| agent | sqlite_10k_est_s | 344 | 275 | 356 | 3 | 1.48 |
