-- 0003_create_metrics_ingest_mv.sql
--
-- SUPERSEDED-BY: 0016_recreate_mv_metrics_ingest.sql
--
-- Migration runners SKIP a file carrying that marker. 0013 drops this view and
-- 0016 recreates it against the new `metrics` columns, so replaying this file
-- is at best wasted work — and against an already-migrated database it FAILS,
-- because the server type-checks a `CREATE ... TO metrics AS SELECT` even when
-- `IF NOT EXISTS` would skip the creation, and `uniqState` no longer converts
-- to the `uniqCombined(14)` column 0015 installed. The statement below is left
-- exactly as it was applied; only this marker is new.
--
-- The second half of the write path: the materialized view that turns rows
-- inserted into `metrics_ingest` (0002) into the aggregate states `metrics`
-- (0001) is made of. Read 0002's header first — it carries the reasoning for
-- why the write path has this shape at all, including the measurement showing
-- that the obvious alternative silently drops `async_insert`.
--
-- Split from 0002 rather than shipped with it because the migration runner
-- posts each file as a single query and ClickHouse's HTTP interface rejects
-- multi-statement bodies. Per README.md, one statement per file. Apply 0002
-- before this: the view names `metrics_ingest` in its FROM.
--
-- Idempotency: IF NOT EXISTS. Re-applying is harmless and will NOT retro-fit
-- changes onto an existing view. Changing the view means a new numbered
-- migration that drops and recreates it.
--
-- ---------------------------------------------------------------------------
-- The view: raw observations in, aggregate states out.
--
-- The GROUP BY is a per-block pre-aggregation, not a correctness requirement —
-- AggregatingMergeTree would collapse the rows eventually either way. It
-- matters because `async_insert` merges many client requests into one block
-- before this view runs, so a busy engine writing the same series repeatedly
-- produces one row per series per flush instead of one row per observation.
-- Grouping on the full `metrics` sort key minus the constant tenant.
--
-- `granularity_s` and `labels` are the descriptive `SimpleAggregateFunction`
-- columns, so they take `max`/`any` here to match the merge functions declared
-- in 0001 rather than an arbitrary row's value.
--
-- quantilesDDState's FIRST parameter — 0.01 — is the relative accuracy and is
-- the ONLY parameter that describes the stored sketch. THE 0.01 IN THIS FILE
-- IS THE ONE THAT MATTERS. Changing it is not a tuning knob: it silently
-- repoints every subsequently written sketch's bucket mapping, the coarser
-- mapping wins every future merge, and the original values are unrecoverable.
-- The trailing 0.5 is a nominal level; `quantilesDDMerge` picks its own levels
-- at read time. `bayou_clickhouse::QuantileAccuracy` guards this value from
-- the Rust side and a test asserts the two agree.
-- ---------------------------------------------------------------------------

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest TO metrics AS
SELECT
    'default'                                AS tenant_id,
    metric_id                                AS metric_id,
    bucket_ts                                AS bucket_ts,
    label_hash                               AS label_hash,
    max(granularity_s)                       AS granularity_s,
    any(labels)                              AS labels,
    minState(value)                          AS num_min,
    maxState(value)                          AS num_max,
    sumState(value)                          AS num_sum,
    countState()                             AS num_count,
    avgState(value)                          AS num_avg,
    quantilesDDState(0.01, 0.5)(value)       AS num_quantiles,
    uniqStateIf('', 1 = 0)                   AS str_uniq
FROM metrics_ingest
GROUP BY metric_id, bucket_ts, label_hash;
