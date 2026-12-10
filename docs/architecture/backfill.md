# Descriptor archives and creation-time backfill

Backfill requires a connection provisioned at the current storage schema version
and Postgres migration `0025_metric_backfill.sql`. The descriptor archive was
introduced in storage schema v4.

## Scope and semantics

Descriptors may opt into retaining every accepted matching event for 1 hour, 1 day,
or 7 days. This is independent of the representative sample catalog. Archiving
starts after engines install the setting; enabling it cannot recover older events.
Retention is measured from original ingestion time, not an event's timestamp.

New enabled base metrics may request a lookback within every associated descriptor's
configured retention. Existing metrics, edits, and derived metrics cannot request a
backfill. The job freezes the definition, bindings, descriptors, resolved timestamp
policy, metric-version UUID, storage revision, and historical interval at creation.
Normal live collection continues with the usual snapshot propagation delay.

The historical interval is half-open, ending at creation. Backfill covers retained,
committed archive rows visible to its scan; it cannot promise source completeness
before archiving was enabled, during outages, or for in-flight writes that become
visible after the scan. Live collection begins when an engine installs the metric;
creation is not a distributed ingestion barrier. The UI must state these boundaries
and distinguish a successful scan from proof of complete source history.

## Storage and evaluation

Keep raw JSON text unchanged; never serialize a Zen Variable back into JSON.
Archive rows carry tenant, descriptor, original arrival time, expiration, and an
engine-generated event-occurrence UUID shared across matching descriptors. Replay
unions descriptor coverage by occurrence UUID, so overlapping descriptors do not
multiply extracted values; independent producer retries remain distinct events.

Use MergeTree with time partitions, tenant/descriptor/time ordering, and row TTL.
Expiration is also filtered in reads: ClickHouse TTL deletion happens during merges,
not at an exact deadline. Retention edits affect future writes. Existing rows retain
the expiration assigned at ingestion. Descriptor changes do not rewrite old events.
Replay applies the frozen current selectors and bindings to archived raw events.

The Rust engine owns replay. A single-metric schedule runs the same parser and
extractor used by live ingestion, with the archived arrival time supplied as its
clock. This preserves decimal precision, array extraction, label hashes, timestamp
fallback, and percentile accuracy. Replay bypasses public ingestion, sampling,
archiving, and engine traffic telemetry. Existing ClickHouse metric-write summaries
include replay writes. Existing ClickHouse ingest materialized views
still build metric aggregate states from extracted rows.

## Jobs and failures

Postgres owns jobs, claimed atomically through an engine-only control-plane route;
the engine does not connect to Postgres. Claims prevent concurrent workers from
replaying the same job. Processing and reads are bounded: one job per engine, 64 events per page, 32 MiB
maximum page response, 1 million events / 1 GiB payload per job, 100 million output
rows, and a 15-minute deadline. Hitting a bound fails the job explicitly. Storage
connection revisions are pinned; changing storage fails queued jobs from the old
revision. A claim never migrates between destinations. Progress records scanned
events and acknowledged output rows. A failed or interrupted job may have partial
output and is never automatically retried: aggregate inserts are not idempotent.
A timeout after a write is an unknown outcome, not proof that nothing committed.
After 16 minutes a running job is reported interrupted even if no worker remains.
Definition edits, disablement, and deletion do not mutate a frozen one-time job.
Metric creation authorization also authorizes historical extraction into that
namespace; status reads use the definition's current namespace permissions.

Archive writes participate in ingestion acknowledgement. They must not reuse the
best-effort sample queue. Archive failure is reported before metric writes proceed;
producer retries remain subject to the existing at-least-once contract. No payloads
or storage credentials enter job status, logs, or browser responses.

## ClickHouse decision provenance

- **Derived, high confidence:** Rust replay preserves the existing Zen contract;
  translating arbitrary expressions to SQL would introduce a second evaluator.
- **Official:** TTL cleanup is asynchronous; see [TTL](https://clickhouse.com/docs/guides/developer/ttl).
- **Derived:** tenant/descriptor/time sort keys follow `schema-pk-prioritize-filters`;
  time partitions follow `schema-partition-lifecycle` and
  `decision-partitioning-timeseries`. Partition count is bounded by short retention.
- **Official:** batch or acknowledged async inserts follow `insert-batch-size` and
  `insert-async-small-batches`; do not insert one event at a time.
- **Official:** incremental materialized views transform newly inserted blocks,
  following `query-mv-incremental`; they do not replace the Rust extraction contract.
  See [incremental views](https://clickhouse.com/docs/concepts/features/materialized-views/incremental-materialized-view).

## Verification

Rust unit tests cover bindings, decimals, arrays, original arrival clocks, and
corrupt payload rejection. Live Rust tests cover exact payload preservation,
tenant isolation, overlapping descriptors, expiration and cursor boundaries, and
archive failure preventing metric writes. The full-stack test applies isolated
Postgres and ClickHouse schemas and exercises authoring, replay alongside live
collection, original time buckets, creation-only validation, concurrent claims,
and terminal partial-failure status. See [testing](../testing.md).
