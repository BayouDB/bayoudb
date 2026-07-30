-- 0016_recreate_mv_metrics_ingest.sql
--
-- Recreates the numeric write path's materialized view, dropped by 0013. This
-- file REPLACES 0003 as the home of the numeric `-State` combinators: 0003
-- remains on disk as history, but the object it describes no longer exists.
-- Every guard that used to `include_str!` 0003 now reads this file.
--
-- *** THE WRITE-LOSS WINDOW OPENED BY 0013 CLOSES HERE. ***
--
-- Read 0002's header for why the write path has this shape at all — the short
-- version is that `INSERT ... SELECT` silently discards `async_insert`, so raw
-- rows go into a `Null` table and this view applies the combinators.
--
-- The GROUP BY is a per-block pre-aggregation, not a correctness requirement —
-- `AggregatingMergeTree` would collapse the rows eventually either way. It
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
-- at read time. `bayou_clickhouse::QuantileAccuracy` guards this value from the
-- Rust side and a test asserts the two agree.
--
-- `argMinState` / `argMaxState` order by the composite `(event_ts, value)`,
-- never by `event_ts` alone. `event_ts` is whole seconds, so ties within a
-- bucket are normal, and a bare-timestamp tie resolves arrival-order dependent
-- AND changes after a background merge. See 0011's header for the measurement.
-- The tuple makes the larger value win a tie for `last` and the smaller win for
-- `first`, deterministically and without any cross-replica coordination.
--
-- `varPopState`, not `varSamp` — see 0011.
--
-- `uniqCombinedStateIf(14)('', 1 = 0)` writes the empty string state a numeric
-- metric must leave behind. Precision 14 must match 0015's column type and
-- `apps/web/lib/query/sql.ts`'s read; a mismatch is a loud server error.

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest TO metrics AS
SELECT
    'default'                                    AS tenant_id,
    metric_id                                    AS metric_id,
    bucket_ts                                    AS bucket_ts,
    label_hash                                   AS label_hash,
    max(granularity_s)                           AS granularity_s,
    any(labels)                                  AS labels,
    minState(value)                              AS num_min,
    maxState(value)                              AS num_max,
    sumState(value)                              AS num_sum,
    countState()                                 AS num_count,
    avgState(value)                              AS num_avg,
    quantilesDDState(0.01, 0.5)(value)           AS num_quantiles,
    argMinState(value, (event_ts, value))        AS num_first,
    argMaxState(value, (event_ts, value))        AS num_last,
    varPopState(value)                           AS num_var,
    uniqCombinedStateIf(14)('', 1 = 0)           AS str_uniq
FROM metrics_ingest
GROUP BY metric_id, bucket_ts, label_hash;
