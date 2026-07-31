-- 0011_add_metrics_gauge_dispersion_columns.sql
--
-- Three new numeric aggregate states on `metrics`, backing four Query API
-- aggregation kinds: `first`, `last`, `variance`, and `stddev`. One variance
-- state serves both dispersion readings — `stddev` is `sqrt(varPopMerge(...))`
-- at read time, not a second column.
--
-- Metadata-only: `ADD COLUMN` on an `AggregateFunction` column writes no parts
-- and enqueues nothing in `system.mutations`. Existing rows read the new
-- columns as empty states, which is exactly why the deployment step that
-- accompanies this chain is a TRUNCATE (see README and
-- plans/completed/metrics-aggregate-vocabulary.md): an empty `argMax` state reads as `0`,
-- indistinguishable from a real zero, and an empty `varPop` state reads as
-- `nan`, which the query service rejects as upstream corruption. Raw
-- observations were never stored, so there is nothing to backfill from.
--
-- ORDERING KEY — the composite `(event_ts, value)`, never `event_ts` alone.
-- `event_ts` is whole seconds (0012 adds it as `DateTime('UTC')`, matching the
-- engine, which has no sub-second timestamp). At the 5s `Spillway` preset a
-- bucket spans five distinct second values, so several observations sharing one
-- timestamp is the normal case. `argMax` tie resolution over a bare timestamp
-- is arrival-order dependent AND CHANGES AFTER A BACKGROUND MERGE — measured on
-- 26.3.17.56, three observations sharing one second read 10/30/10 before
-- `OPTIMIZE FINAL` and 10/30/20 after. Ordering by the tuple returned 30 for
-- every arrival order, stable across the merge. Two observations sharing both
-- `event_ts` and `value` are indistinguishable, so the tuple is a *total* order
-- on observable rows: no per-replica sequence number, and so no cross-replica
-- coordination. State cost 22 bytes, against 14 for the bare `DateTime`.

ALTER TABLE metrics
    ADD COLUMN IF NOT EXISTS num_first AggregateFunction(argMin, Float64, Tuple(DateTime('UTC'), Float64))
        COMMENT 'Bucket-opening observation, ordered by (event_ts, value). Meaningful only where countMerge(num_count) > 0 — an empty state reads as 0, which a real zero also does.',
    ADD COLUMN IF NOT EXISTS num_last AggregateFunction(argMax, Float64, Tuple(DateTime('UTC'), Float64))
        COMMENT 'Bucket-closing observation (the gauge read), ordered by (event_ts, value). Meaningful only where countMerge(num_count) > 0 — an empty state reads as 0, which a real zero also does.',
    ADD COLUMN IF NOT EXISTS num_var AggregateFunction(varPop, Float64)
        COMMENT 'POPULATION variance, not sample. varSamp is undefined at n = 1 and returns nan, and a single-observation bucket is routine at 5s granularity; the query service rejects non-finite values as upstream corruption, so varSamp would turn an ordinary sparse series into a 500. varPop returns 0 there. Sample variance stays derivable as varPop * n/(n-1) from num_count.';
