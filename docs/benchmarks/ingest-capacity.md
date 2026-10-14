# Sustained ingest capacity under query load

Run against the local ClickHouse stack:

```sh
just up
just benchmark-ingest
# Open target/benchmark-results/ingest-capacity/index.html
```

The recipe compiles an optimized Rust harness, starts its own engine on an
available loopback port, and creates a fresh, canonically initialized ephemeral
ClickHouse database for every measurement. No running web app or engine is
needed. Databases are dropped after each measurement; existing application data
is untouched. ClickHouse must already be reachable; unavailable storage fails
rather than skipping the benchmark.

Defaults: **1, 2, 4, 8, 16 matching metrics per event**, 1,000 events per batch,
32 continuously active ingest clients, 5 seconds warmup, 20 seconds measurement,
and three independent repeats. The second repeat reverses metric order to expose
thermal/order drift. This takes roughly seven minutes plus compilation and
schema setup. Increase measurement duration for steadier capacity evidence.

```sh
# Quick correctness/smoke run, not capacity evidence.
just benchmark-ingest --metrics 1,2,4 --seconds 2 --warmup-seconds 1 \
  --repeats 1 --concurrency 4 --batch-size 120 \
  --output target/benchmark-results/ingest-capacity-smoke

# Longer measurement and larger fan-out.
just benchmark-ingest --metrics 1,2,4,8,16,32 --seconds 60 --repeats 3 \
  --concurrency 64 --batch-size 1000 \
  --output target/benchmark-results/ingest-capacity-c64

just benchmark-ingest --help
```

Use a different `--output` directory to preserve each run. The default directory
is overwritten. All artifacts live under ignored `target/` by default. The
recipe loads the root `.env` and maps `CLICKHOUSE_URL` (or host/HTTP port), user,
and password to the testkit connection. Explicit `BAYOU_TEST_CLICKHOUSE_URL`,
`BAYOU_TEST_CLICKHOUSE_USER`, and `BAYOU_TEST_CLICKHOUSE_PASSWORD` take precedence.
`CLICKHOUSE_WRITE_CONCURRENCY` controls the production writer and is recorded.
Endpoint credentials are not written into reports.

## Measured boundaries

**Ingestion:** actual loopback TCP HTTP request, bearer authentication, production
axum routing/admission, JSON parsing, descriptor lookup, Zen evaluation of `value`,
row construction, production writer, and ClickHouse materialized views. Every
event matches every installed metric, so N metrics means N rows per event.
Each row has value 1, no labels, and a timestamp drawn from 120 thirty-second
buckets over a fixed hour. Batches smaller than 120 populate fewer buckets.
Metric definitions are preinstalled as a runtime snapshot; snapshot polling,
Postgres, sampling, archive retention, and telemetry export are excluded.

**Acknowledgement:** explicit `ack=committed`, not buffered delivery. Each
response must have HTTP 200, the exact accepted event and emitted row counts,
no rejected/unwritable rows, and nonempty entirely committed write groups.
HTTP 207 is a failure. Client retries and redirects are disabled. Throughput is
successful requests × batch size divided by elapsed time from worker launch
through the final ingest completion, including drain. No requests are launched
after the measurement deadline; in-flight requests are awaited. Errors count
separately and invalidate the measurement. Latencies include reading and checking
the complete response, not just receipt of headers.

**Queries:** one independent query client repeatedly reads `sumMerge(num_sum)`
for the first metric, grouped by stored bucket, during ingestion. It uses tenant,
metric, and time predicates, an ordered bounded result, disabled query caching,
a 10-second execution limit, and a 256-MiB memory limit. It reads through the
ClickHouse HTTP interface; **this is not authenticated web `/api/query/v1`
latency**. For that boundary use `just benchmark-query-capacity`. The raw report
includes the exact SQL. Warmup must make data queryable before measurement.
Each measured response must contain a nonempty, finite, positive, ordered series
within the fixture range.

Queries start every 100 ms by default (`--query-interval-ms`). A slow query
prevents overlap; missed scheduled starts are counted instead of issuing a
catch-up burst. Percentiles describe completed successful queries, with failures
and skipped starts reported separately. They are not an open-loop overload SLO;
inspect those counters before interpreting latency. Small query sample counts
make p99 little more than the maximum observed value.

After ingest drains, an untimed query checks **exact merged counts and sums for
every metric and bucket**, including warmup. This catches lost, duplicated,
misrouted, or incorrectly timestamped output. Failed reads, acknowledgements,
or count verification mark the run invalid and make the command exit nonzero.
Valid runs alone appear in charts. Results are checkpointed after each cell;
`status: running` means an incomplete run, never a successful suite.

The workload intentionally measures simple low-cardinality metrics. It does not
represent large event bodies, expensive expressions, labels, history scans,
remote networking, or mixed tenants. Background merges stay enabled and data
accumulates during each cell. There is no forced `OPTIMIZE FINAL` or storage
reset inside the measured window.

## Generator overhead and finding capacity

The generator and engine are **separate OS processes**. JSON is serialized once,
then immutable reference-counted bytes are reused in every request; no per-event
random generation or serialization occurs in the timed loop. Connections are
pooled and workers run continuously, without synchronization between request
waves. Generator threads default to 2; engine threads default to available
parallelism. Override with `--client-threads` and `--engine-threads`.

A two-second no-storage calibration exercises the same HTTP client, payload,
concurrency, body consumption, response shape, and acknowledgement validation
against a separate mock server. It omits engine processing and ClickHouse. This
is an approximate generator/transport ceiling, not an engine throughput result.
The report warns if a real cell exceeds 70% of that rate. Calibration duration
is configurable with `--calibration-seconds`. Linux reports generator process
CPU seconds (including its query client); other platforms report null. CPU
measurement is diagnostic and not subtracted from wall-clock throughput.

Separate processes still compete for host CPU, memory, and networking with
ClickHouse. Run on an otherwise idle host. Try concurrency 16, 32, 64, and 128
with unchanged batch size; throughput should plateau before claiming saturation.
Repeat with more client threads if calibration headroom is small. The suite does
not automatically declare that a single concurrency setting is maximum capacity.
For strict isolation, run on dedicated CPUs/hosts with a purpose-built external
load driver; this local suite does not launch a remote generator.

## Output and validation

- `index.html`: standalone offline report, throughput and latency charts,
  selectable p50/p95/p99, repeated-run dots/medians, results table, environment,
  configuration, exact query, and failure details. No CDN/network dependencies.
- `results.json`: versioned schema, raw successful per-request microsecond
  samples, failures, throughput, drain time, query scheduling misses, optional
  generator CPU, configuration, commit/dirty state, compiler and ClickHouse
  versions. All per-cell samples are kept; no percentile averaging.
- `summary.csv`: one row per cell for spreadsheets and comparisons.

This is an operator benchmark, not a CI timing gate. Database-free harness tests:

```sh
cargo test --locked -p bayou-bench --example ingest_capacity
```

Normal completion drops each fixture database and stops each child engine.
An interrupted/aborted process can leave a `bayou_test_*` database, as with the
other integration harnesses; see `just test-clean` in `docs/testing.md`.

The workload follows ClickHouse skill rules `schema-pk-filter-on-orderby`
(tenant/metric/time prefix), `insert-async-small-batches` (production committed
async writes), and `insert-optimize-avoid-final` (natural background merging).
