# Ingest overview

The console owns configuration and operational summaries. Arbitrary queries belong to
Grafana and the Query API; there is no `/query` console screen. Metric previews remain
available in the catalog. Collection verification leads to the catalog or Grafana.

The overview starts with all namespaces authorized for `definitions:read`, including
empty namespaces and namespaces containing only equations. A namespace row summarizes
stored observations, extraction errors, and latest ingestion across its current base
metric versions. Selecting a namespace (`/?namespace=<uuid>`) shows its individual
metric statistics and links into the metric catalog. Above the metric table, a namespace
summary totals stored observations, metric evaluations, approximate active series,
filter/extraction errors, filtered evaluations, and missing values for the same window.
It also shows configuration counts, metrics with stored observations, throughput, and
the latest ingestion time. Evaluations can count the same event once per metric;
series totals count each metric's label combinations independently, not a namespace-wide
distinct union. Missing or inaccessible scopes
stay explicit; they never silently select another namespace. Configuration counts
remain visible while statistics load or storage is unavailable.

Organization incoming/accepted/rejected/unmatched events remain a separate compact
summary: events are not namespace-owned and may feed multiple metrics and namespaces.
Namespace totals count observations, not unique incoming events. Equations are counted
as configuration only because they do not ingest. Setup guidance is disclosed beneath
the overview once metrics exist, keeping routine operation focused on namespaces.

## Shared rollups

This is an observability workload: repeated tenant/version-scoped last-hour or last-24-hour reads,
minute resolution, eventual freshness, and 30-day retention. Namespaces remain in
Postgres; the server resolves authorized metric-version UUIDs before analytical reads.

The overview and metric details offer Hourly (last hour, the default) and Daily
(last 24 hours) summaries. These are rolling windows, not calendar periods. Both
merge the same minute aggregate states, including distinct-series states; no extra
tables or backfill are needed. Windows include the current minute and refresh every
30 seconds. Throughput divides counts by the selected window's duration.

- `ingest_summary`: engine-authored minute counters, keyed by tenant, metric UUID,
  and minute. The nil metric UUID denotes organization traffic. Received counts parsed
  batch elements before extraction, including rejected elements. Accepted counts valid
  objects; unmatched counts accepted objects with no descriptor. Per-metric counters
  count candidate events, filter skips/errors, extraction failures, missing values,
  and emitted observations. Array failures can count items, not just events.
- `metric_summary`: incremental views on both Null ingest lanes count stored
  observations (including strings), merge approximate distinct label hashes, and track
  last ingestion time. This measures observations, never storage parts or buckets.
  Aggregate states must be merged on reads even before background merges occur.

Both are shared `AggregatingMergeTree` tables, partitioned monthly with a 30-day TTL.
The sort prefix is `(tenant_id, metric_id, minute)`. Data starts when installed; there
is no invented history/backfill from retained samples or event-time aggregates.
Breaking metric versions have independent summaries. Derived metrics do not ingest.
The overview summarizes current live base versions visible to the operator.

## Delivery and failure

Engine counters use an independent bounded queue and acknowledged async inserts.
They are best-effort operational telemetry, not billing or delivery receipts: saturation,
process termination, and ClickHouse failures can lose counters. Failures are logged;
there is no replay after ambiguous writes. Payloads and labels never enter this queue.
Pre-extraction counts are queued even when extraction later exceeds request limits.
Normal and validation ingestion are included. Unauthenticated/unparseable requests
have no counted event boundaries. Counters remain independent of OTel configuration.

Metric rollups are driven by actual insert blocks, including eventual buffered flushes.
Multiple MV targets are not a transaction: a failed write may have updated one target;
producer retries may duplicate observations, consistent with at-least-once delivery.
The summaries are operational statistics, not an exactly-once ledger.

Organization traffic requires `descriptors:read`; metric summaries require
`definitions:read` for the owning namespace. Every query binds the authenticated tenant,
uses one of these two bounded time windows and scan/memory/time limits. Unavailable storage is shown as
unavailable, never as zero. The configuration overview renders without waiting on it.

## Design basis and verification

**Official:** incremental views and State/Merge aggregation follow
`query-mv-incremental` and [ClickHouse's AggregatingMergeTree documentation](https://clickhouse.com/docs/engines/table-engines/mergetree-family/aggregatingmergetree).
Async inserts follow `insert-async-small-batches`. Native UUID/time/count types and
leading tenant/version filters follow `schema-types-native-types` and
`schema-pk-prioritize-filters` / `schema-pk-filter-on-orderby`.

**Derived:** shared application tables, minute granularity, and 30-day retention suit
this bounded overview. System tables describe database internals, not events discarded
before extraction or Bayou metric definitions. Monthly partitions implement
`schema-partition-lifecycle` without per-tenant partition growth.

Validation covers duplicate insert blocks, string/numeric observations, approximate
series across minutes, tenant isolation, pre-extraction-only traffic, and unavailable
storage. Schema provisioning and ordered migration must install the same objects.
