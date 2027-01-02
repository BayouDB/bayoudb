# Rolling gRPC demo backfill

On this 20-logical-CPU Linux host, 32 concurrent requests completed a
16-hour game history in about 10 seconds. The four-request producer at
`0810200` took 31.30 seconds for the same 1,763,839 events. Both used Node
26.14, a release engine and committed gRPC writes to local ClickHouse.
The timer includes producer startup, generation, serialization, checkpoint
writes and draining. It excludes stack startup and catalog provisioning.

The initial rolling implementation shared a client within each worker.
It took 10.00 and 9.85 seconds at 32 slots. The previous producer ran between
those measurements. A separate run with independent SDK flush barriers per
slot took 9.75 and 10.86 seconds at 32 slots and 10.60 seconds at 24 slots.
Each comparison used an isolated database and checked event counts and an
aggregate checksum over per-metric, bucket and label counts, rounded sums
and distinct strings. Peak Node RSS increased from 395 MiB to about 1.9 GiB
at 32 slots. Engine and database memory are additional.

## Release sweep

Run the [demo backfill sweep](../testing.md) to compare the same four hours
of generated events across settings. These measurements used 440,987 events
per run. The fixture compared every grouped result row across all four runs.

| Slots | Seconds | Events/s | Peak Node RSS (GiB) |
| ---: | ---: | ---: | ---: |
| 8 | 4.24 | 104,000 | 1.10 |
| 16 | 3.20 | 138,000 | 1.36 |
| 32 | 2.46 | 179,000 | 1.66 |
| 64 | 2.91 | 152,000 | 1.96 |

The default caps concurrency at 32 and scales down with CPU and memory.
These are local timings with other workloads on the host. The game workload
includes nested events, multiple matching metrics and both numeric and string
writes. The [capacity benchmark](ingest-capacity.md) measures different work.
