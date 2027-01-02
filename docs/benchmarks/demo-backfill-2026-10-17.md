# Demo startup backfill

This historical measurement predates the [rolling gRPC producer](demo-backfill-2027-01-01.md).

The October history producer batched up to 8,000 events / 8 MiB of decoded JSON and
waited for up to four committed requests concurrently. Previously it sent one
minute of history per request, serially. Neither the event population nor the
ClickHouse acknowledgement mode changes. The regular and SaaS demos share this
producer.

## Local measurement

Run `cd apps/web && bun test ./integration/demo-backfill.live.ts` with the shared
databases running. The fixture creates isolated databases, provisions all 16 demo
metrics, and sends the same hour of events through the real engine on Node.
Each run includes generation, JSON serialization, durable acknowledgements, and
checkpoint writes; provisioning and snapshot readiness are outside the timed
window. The concurrent measurement also checks that a completed restart sends
no historical events. The engine is the default **debug build**, ClickHouse is
26.9.19.9, Node is 26.7.0, and event sampling remains enabled.

| Producer | Events per run | Run 1 | Run 2 | Mean events/s |
| --- | ---: | ---: | ---: | ---: |
| Serial one-minute batches | 110,310 | 21.60 s | 21.47 s | 5,122 |
| Bounded concurrent batches | 110,310 | 7.10 s | 7.22 s | 15,411 |

The order was serial, concurrent, concurrent, serial. Mean elapsed time improved
by **3.01×**. This measures the backfill phase, not database startup or builds;
hardware, engine build mode, and concurrent workloads affect timings.

All four runs produced identical counts, sums rounded to six decimal places,
and distinct-string counts at each metric/bucket/label hash. Unit tests also
compare every generated event across a full day and verify that failed waves
drain outstanding requests, preserve the uncertain checkpoint, and refuse replay.

For the full 24-hour unit-test window the deterministic workload contains 2,645,868 events:
334 requests in 84 waves, versus 1,440 serial requests. This request-count
comparison is a generator check, not a measured full-day elapsed-time claim.
The largest generated request was 4,648,503 bytes, below both the producer's
8 MiB cap and the engine's 16 MiB admission limit.

Raw timings from the latest run are written to
`target/benchmark-results/demo-backfill/measurements.json`. No timing threshold
is asserted in tests.

## Rationale

**Official guidance:** ClickHouse best-practice rules `insert-batch-size` and
`insert-async-small-batches` favor amortizing insertion overhead and retaining
`wait_for_async_insert=1` when committed acknowledgement is required.

**Derived choice:** four concurrent requests and the conservative event/byte caps
bound demo memory and reduce serial acknowledgement waits. A wave's exclusive
end is checkpointed before submission, and its cursor advances only when every
request succeeds. Interrupted waves require explicit recovery rather than an
automatic replay that could inflate counts.
