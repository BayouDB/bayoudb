# Scripts

- [Demo workload](#ingestion-load-test-ingest-loadk6js): multiple event types and metrics.
- [Single-metric throughput](#single-metric-throughput-ingest-single-metrick6js): one event type, one metric row per event, one-second counts.

## Single-metric throughput (`ingest-single-metric.k6.js`)

Use this benchmark to measure a minimal extraction workload and graph its
events per second. Every event has the same small payload:

```json
{"eventName":"ingest_throughput","value":1}
```

### Create the descriptor and metric once

In the console, create an enabled descriptor named **Ingest throughput events**
using the payload above as its example. Match `eventName` exactly to the string
`ingest_throughput` and select **wall-clock / arrival time** for its timestamp
policy (`{"kind":"wallClock"}`). Leave event archiving off for this benchmark.

Create one enabled metric attached to that descriptor:

| Setting | Value |
| --- | --- |
| Name | `ingest_events` |
| Value type | Numeric |
| Row source | Event (one observation per event) |
| Value expression | `value` |
| Filter | None |
| Labels | None |
| Granularity | **1 second** (enter a custom interval) |
| Timestamp | Inherit the descriptor's wall-clock policy |

Use a namespace you can query in Grafana and an ingest key for the same tenant.
Keep this as the only metric matching the test payload, including metrics on
other overlapping descriptors. The payload has no `game` field and does not
match the default Starfall Arena descriptor. This script does not create the
descriptor or metric; wait for the engine to load the configuration before running.

### Run the load

With the stack running (for example, `just demo --release`) and `k6` installed,
run from the repository root:

```sh
export BAYOU_INGEST_KEY='byu_REPLACE_WITH_YOUR_KEY'

# Offer 10,000 events/s for two minutes: 200 requests/s × 50 events.
k6 run -e RATE=200 -e BATCH_SIZE=50 -e DURATION=2m scripts/ingest-single-metric.k6.js

# Unpaced load with 50 concurrent workers.
k6 run -e MODE=max -e VUS=50 -e BATCH_SIZE=250 -e DURATION=2m scripts/ingest-single-metric.k6.js

# Measure one event per HTTP request instead of batching.
k6 run -e RATE=200 -e BATCH_SIZE=1 scripts/ingest-single-metric.k6.js
```

It supports the same [configuration](#configuration) and reports the same
[k6 metrics](#reading-results) as the demo load script, except for `SCALE`.
Defaults are rate mode, 200 requests/s, 50 events/request, 30 seconds, and
committed acknowledgements. "Single event" means one event type producing
one metric observation; batches still contain multiple events unless
`BATCH_SIZE=1`.

Preflight writes one real event and requires exactly one acknowledged metric
row. Every load batch must then acknowledge exactly `BATCH_SIZE` rows. Zero
rows or extra rows fail the checks, as do rejected events and failed writes.
The response cannot verify the metric's name, granularity, or timestamp policy;
check those settings in the console. Preflight adds one observation to the chart
but is excluded from the custom k6 counters. Failed batches are never retried.

### Graph events per second

In Grafana, select the BayouDB datasource, the metric's namespace, and
**`ingest_events`**. Use a time-series query with aggregation **count**, a
**1-second rollup**, and no grouping. Use the current metric version and a short
range covering the run, such as the last five minutes. Set the display unit to
events/second and exclude the in-progress bucket when comparing complete seconds.

Each complete one-second bucket's count is the number of stored observations
for events received during that second. No derivative or rate function is
needed. With this one-to-one definition, 10,000 observations in a one-second
bucket means 10,000 events/s. `sum` also equals `count` because every value is 1.
If you choose a wider rollup, divide its count by the rollup's duration in seconds
to obtain average events/s; its raw count is no longer a per-second rate.

Wall-clock bucketing measures server arrival time, not the exact second that
storage commits finish. Writes can appear after acknowledgement/flush latency,
and `ACK=buffered` does not prove persistence. Compare the chart with k6's
`ingest_acknowledged_events`, `ingest_acknowledged_rows`, and failures; the two
acknowledged counters should be equal. The first and last seconds may be partial,
and batch arrivals can cause uneven counts between seconds. The console overview
uses longer summary windows; use the Grafana query for one-second resolution.

## Ingestion load test (`ingest-load.k6.js`)

Runs a k6 load test against BayouDB's `POST /ingest` endpoint using the
Starfall Arena demo workload from [demo-game.mjs](./demo-game.mjs). It exercises
all 16 seeded base metrics, array fan-out, purchase filters, string distincts,
and catalog-only/unmatched events.

The script cycles through the current five-second simulation tick at the
requested load. This adds real metric writes alongside the demo producer:
counts and sums increase, while player IDs and label cardinality stay bounded.
It measures the write path, not additional independent players or gameplay replay.

### Quick start

You need the `k6` CLI installed and available on your PATH, plus a running,
seeded demo. Run these commands from the repository root.

1. Start the demo with optimized builds and wait for seeding to finish:

   ```sh
   just demo --release
   ```

2. In another terminal, set a producer ingest key for that seeded tenant
   (create one in the console if needed), then run the test:

   ```sh
   export BAYOU_INGEST_KEY='byu_REPLACE_WITH_YOUR_KEY'
   k6 run scripts/ingest-load.k6.js
   ```

The default run offers **200 requests/s × 50 events = 10,000 events/s** for
30 seconds. Before starting the load, a preflight sends one real full-tick
batch and requires a fully acknowledged response with at least one extracted
metric row. A valid key for an unseeded tenant is not enough.

See [the demo guide](../docs/demo.md) for setup and workload details.

### Load modes

**Rate mode** (default) schedules a fixed number of requests per second.
Offered event throughput is `RATE × BATCH_SIZE`; actual acknowledged throughput
depends on the client and server keeping up.

```sh
k6 run -e RATE=200 -e BATCH_SIZE=50 -e DURATION=2m scripts/ingest-load.k6.js
```

**Max mode** runs a fixed number of virtual users (VUs) without pacing. Each VU
sends its next batch as soon as the previous response arrives. Increase `VUS`
to explore saturation, watching failures, latency, and client CPU.

```sh
k6 run -e MODE=max -e VUS=50 -e BATCH_SIZE=250 -e DURATION=2m scripts/ingest-load.k6.js
```

To target another ingest endpoint or measure buffered acknowledgements:

```sh
k6 run -e BASE_URL=http://127.0.0.1:8080 -e ACK=buffered scripts/ingest-load.k6.js
```

All examples use the exported `BAYOU_INGEST_KEY`. You can also pass it with
`-e BAYOU_INGEST_KEY="$BAYOU_INGEST_KEY"`.

### Configuration

Set environment variables in the shell or pass them with k6's `-e NAME=value`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BAYOU_INGEST_KEY` | Required | Producer ingest key for the seeded tenant; sent as a Bearer token. |
| `BASE_URL` | `http://127.0.0.1:8080` | Ingest server base URL, without `/ingest`. |
| `MODE` | `rate` | `rate` for fixed request arrival rate; `max` for unpaced VU loops. |
| `RATE` | `200` | Requests per second in rate mode. |
| `VUS` | `50` | Concurrent workers in max mode. |
| `BATCH_SIZE` | `50` | Events per load-test request, from 1 to 10,000. |
| `DURATION` | `30s` | Load duration, such as `30s` or `2m`; setup and in-flight completion can add time. |
| `ACK` | Unset (`committed`) | `committed` or `buffered`; unset leaves the endpoint's committed default in effect. Buffered acknowledgement means acceptance into ClickHouse memory, not persistence. |
| `SCALE` | `1` | Queue-wait value multiplier, not a traffic multiplier. Use `3` with a SaaS Northstar tenant key. |
| `PREALLOCATED_VUS` | `max(10, ceil(RATE / 10))` | Initial worker pool in rate mode. |
| `MAX_VUS` | `max(50, RATE, PREALLOCATED_VUS)` | Worker ceiling in rate mode; must be at least `PREALLOCATED_VUS`. |

Count settings must be positive safe integers, and `SCALE` must be positive
and finite. Requests are gzip-compressed, use a 30-second timeout, and do not
follow redirects. The endpoint caps a request at 10,000 events and 16 MiB after
decoding; increasing batch size still needs to respect both limits.

### Reading results

| Metric | Meaning |
| --- | --- |
| `ingest_sent_events` | Events attempted by load-test iterations. |
| `ingest_accepted_events` | Events reported as passing validation; this does not prove delivery. |
| `ingest_rejected_events` | Number of rejected events reported by the endpoint. |
| `ingest_acknowledged_events` | Events from fully successful batches under the selected acknowledgement mode. |
| `ingest_acknowledged_rows` | Extracted metric rows from those successful batches; fan-out means rows and events differ. |
| `ingest_failed_batches` | Batches that failed either response check. |
| `ingest_ack_ms` | HTTP request duration in milliseconds for fully successful batches. |

The custom counters above cover load-test iterations, not the setup preflight.
A successful batch requires HTTP 200, every event accepted, no rejected events
or unwritable rows, and the expected acknowledgement on every returned group.
Catalog-only or unmatched events can legitimately produce zero metric rows.

The test exits nonzero if any HTTP request fails, any response check fails, or
rate mode drops an iteration. There is no latency threshold. Watch
`http_req_failed`, `checks`, `dropped_iterations`, and latency alongside server
telemetry. Dropped iterations can mean too few workers or a saturated load
generator; adjust the rate-mode VU limits or run k6 on a separate machine.

Failed batches are never retried: partial writes and timeouts may already have
written data, so retrying could inflate aggregates. If preflight fails, check
that seeding has finished, the URL points to the ingest server, and the key
belongs to the seeded tenant.
