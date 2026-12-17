# Ingest throughput: bounded Rayon and sampling

The CPU path is in `bayou-engine`, where raw JSON can be split before constructing Zen's non-Send values. No change to label encodings, expression semantics, storage, or the HTTP contract.

## Committed HTTP, same-host comparison

Baseline: `cd900c8`. Intel i5-14600K, 20 hardware threads, Rust 1.97.1 release, Docker Compose ClickHouse and Postgres, local Next.js production build. Other host services remained running. These are not the website's historical measurements.

The paired run used the `just benchmark-http` fixture and measurement loop, shortened to a 4 s warm-up at 32 clients followed by 30 s each at 64 and 192 clients. All POSTs carried 10,000 identical `{"eventName":"checkout","amount":1}` events, one matching numeric metric, committed acknowledgement. The Query API reader targeted 10 reads/s, one at a time. Each run checked that the increase in the metric sum equaled all completed events. Throughput includes draining responses. Engine CPU/event is the change in Linux process user + system time (/proc/PID/stat fields 14 and 15, 100 ticks/s) divided by completed events. It excludes ClickHouse, the web server and the generator. Query counts below 300 mean the reader could not maintain its target.

| Build | Clients | Events/s | CPU ns/event | POST p95 ms | Reads | Query p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| Baseline | 64 | 3849794 | 3166 | 211.02 | 300 | 35.06 |
| Baseline | 192 | 4464952 | 2744 | 626.42 | 300 | 89.10 |
| Candidate | 64 | 5596920 | 1298 | 154.20 | 300 | 57.53 |
| Candidate | 192 | 6705180 | 1312 | 373.73 | 291 | 162.58 |

At 192 clients, throughput rose **50.2%** and engine CPU/event fell **52.2%**. Query p95 rose from **89 to 163 ms**. At 64 clients the candidate exceeded the baseline's 192-client throughput with lower query p95. For a mixed workload, start with 64 clients rather than targeting peak ingest.

## Attribution

In the 192-client trial with the same 32-client warm-up but no intervening 64-client run, applying Rayon to every eligible batch cost 3,030 CPU ns/event and yielded 4.37M events/s. Request concurrency already saturates much of the machine. The implementation now allows inner parallelism only when fewer than two other batches are processing, and only for at least 256 elements. It uses at most eight ordered chunks. Keyed sampling remains serial; shape sampling and skewed output budgets can trigger a serial retry.

The main high-concurrency improvement was removing per-event contention on the sampling limiter for exact-match descriptors. All eligible events for a descriptor share one empty key and timestamp, so the first eligible payload determines quota for the request. Subsequent eligible payloads count as quota skips. Raw JSON is borrowed, and a single resolved descriptor fits inline.

Before the final cleanup, the optimized build was measured in adaptive / off / adaptive order (32-client warm-up then 192 clients). The one-thread control fell between the two adaptive runs. There is no clear evidence that Rayon alone improves saturated HTTP throughput.

| Build | Clients | Events/s | CPU ns/event | POST p95 ms | Reads | Query p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| Adaptive 1 | 192 | 6583340 | 1334 | 377.33 | 272 | 180.20 |
| Rayon off | 192 | 6667484 | 1299 | 373.97 | 294 | 172.28 |
| Adaptive 2 | 192 | 6779242 | 1320 | 369.93 | 299 | 156.07 |

## Single caller, no network

Criterion `ingest/parse_schedule_extract`, nested realistic events, 20 samples, 0.5 s warm-up and 2 s target measurement per size. Point estimates in events/s:

| Batch | Baseline | Candidate, Rayon off | Candidate, default |
|---:|---:|---:|---:|
| 1,000 | 744,380 | 729,430 | 1,816,700 |
| 10,000 | 650,490 | 672,940 | 2,132,000 |

This is where Rayon helps directly. These are wall-clock rates, not CPU savings or committed HTTP throughput.

## Reproduction

```sh
just benchmark-gates
cargo bench --locked -p bayou-bench --bench ingest -- 'parse_schedule_extract/(1000|10000)$' --sample-size 20 --warm-up-time 0.5 --measurement-time 2 --noplot
just benchmark-http
```

Prefix with `RAYON_NUM_THREADS=1` for the serial control. The full HTTP recipe runs the longer published sweep, not this shortened sequence or the CPU instrumentation. To repeat the paired subset, set the script's runs to `[[10000,32,4],[10000,64,30],[10000,192,30]]` and stop after the first isolated stack. Sample CPU ticks immediately before and after the timed request loop. Compare builds on the same host without overlapping loads. Short runs and identical payloads are not a production capacity guarantee.
