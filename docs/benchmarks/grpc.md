# gRPC producer burst benchmark

Follow [SDK test setup](../testing.md#grpc-and-producer-sdks), then run:

```sh
cargo build --locked --release --example sdk_fixture
(cd sdks/typescript && bun run build)
python sdks/run.py --bench
ACK=buffered python sdks/run.py --bench
```

Each run launches a release-mode engine on loopback against a temporary ClickHouse database with one numeric metric. Each baseline worker and each SDK client warms up with one event, then submits a burst of small checkout events with four concurrent requests. There are 100 events for the unbatched case and 10,000 for each other case. Override `EVENTS`, `BATCHES` (comma-separated), `LINGER` (ms) and `CONCURRENCY` to compare equal volumes or tune the workload. Keep the burst within the default 20,000-event queue. A final flush seals the tail.

JSON lines report events and RPCs per second, observed mean batch size, client CPU time, process peak RSS on Linux and p50/p95/p99 completion times from burst start. HTTP and raw gRPC measure per request. SDKs measure per event and include serialization, queueing and receipt handling. Python clients share a process, so its RSS high-water mark carries across tests.

The runner checks warm-up and measured acknowledgements for HTTP, raw gRPC, [Python](../../sdks/python/README.md) and [Node.js](../../sdks/typescript/README.md). A mismatched acknowledgement or a missing write fails the run. Keep the fixture metric active when adapting this benchmark.

## Local sample

This initial sample includes HTTP connection setup and Python reporting overhead. The current runner warms each worker connection and stops timing before reporting. Single Linux run with Python 3.13, Node 26, ClickHouse 26.9, no TLS or compression, and 5 ms SDK linger. Values are events per second. Burst sizes differ, so use these results to choose starting settings and repeat under representative steady load before sizing deployments.

| Client | Committed, 1 | Committed, 100 | Committed, 1,000 | Committed, 10,000 | Buffered, 1,000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| HTTP | 24 | 2,363 | 17,437 | 60,824 | 1,231,537 |
| Raw gRPC | 24 | 2,368 | 23,209 | 86,923 | 1,486,953 |
| Python sync | 24 | 2,220 | 16,478 | 42,714 | 121,889 |
| Python asyncio | 24 | 2,161 | 16,518 | 23,538 | 206,100 |
| Node | 23 | 2,359 | 17,108 | 65,966 | 339,637 |

The 1,000-event target balances per-request overhead and burst latency. The timer can seal a batch before the count target, especially at 10,000. Committed throughput depends heavily on ClickHouse flush timing. Buffered numbers measure acceptance into memory and provide no durability guarantee.

A separate 200-event buffered burst with two concurrent slots, 50 ms linger and immediate flush took about 43 ms across SDKs before enabling TCP_NODELAY on the server. With it enabled the same SDKs finished in roughly 2–3 ms. The production gRPC listener and benchmark fixture use this setting.

## Query transport

Build the TypeScript SDK and run `node sdks/typescript/query_benchmark.cjs`
with `BAYOU_HTTP_ORIGIN`, `BAYOU_QUERY_ENDPOINT`, `BAYOU_QUERY_KEY`,
`BAYOU_NAMESPACE_ID`, `BAYOU_DEFINITION_ID`, `FROM` and `TO` set for a numeric
metric and fixed UTC window. Set `BAYOU_LOCAL=1` only for trusted plaintext
loopback. Run with a short window and again with 50,000 populated buckets.
Compare the first decoded message (whole result for HTTP), total milliseconds,
point counts and client RSS for single and four concurrent calls. Each combination
runs in a fresh process with one warm-up request. RSS in bytes is measured after
warm-up and sampled every 5 ms and after each batch. The sampled peak can miss
short-lived allocations. Server
completion logs include method, status, bytes, execution and first-write times.
