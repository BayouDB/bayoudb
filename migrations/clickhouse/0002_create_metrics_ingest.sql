-- 0002_create_metrics_ingest.sql
--
-- The write path into `metrics`: a Null-engine ingest table plus a materialized
-- view that applies the `-State` combinators. This file creates the table; the
-- view is 0003, split out only because the HTTP interface takes one statement
-- per request. The two are a single design and this header explains both.
--
-- WHY THIS EXISTS — the alternative was measured and it fails silently.
--
-- `metrics` is all `AggregateFunction(...)` columns, so something has to call
-- `minState`, `quantilesDDState`, and friends. Three ways a client could do
-- that:
--
--   1. `INSERT INTO metrics SELECT ...State(...) FROM input(...)`
--   2. this file: plain rows into a Null table, states built by a materialized
--      view
--   3. serialising `AggregateFunction` binary states in the client
--
-- Option 3 is out: the state binary format is a ClickHouse internal, not a
-- client contract, and a server upgrade may change it with no diagnostic.
--
-- Option 1 was tested against this server (26.3.17.56) and **silently
-- discards `async_insert`**. docs/architecture/engine.md § Delivery Semantics requires every write
-- group to go through `async_insert=1, wait_for_async_insert=1` — that is what
-- buys server-side batching without buffering in the engine and without
-- acknowledging data ClickHouse has not accepted. ClickHouse implements
-- asynchronous inserts only for inserts carrying inline data in a format;
-- `INSERT ... SELECT` (and `input()`, which is one) takes the synchronous path
-- instead. It does not warn. Measured, same server, same data:
--
--   INSERT ... SELECT FROM input()  -> ProfileEvents['AsyncInsertQuery'] = 0
--   INSERT INTO metrics_ingest      -> ProfileEvents['AsyncInsertQuery'] = 1
--
-- and only the second produced a `system.asynchronous_insert_log` row. So
-- option 1 cannot satisfy the delivery contract, and the way it fails to is
-- invisible from the client. Hence option 2.
--
-- The second reason is the sketch. `quantilesDDState`'s relative accuracy is
-- unvalidated by the server: a state built at another accuracy is accepted in
-- silence and, on merge, its coarser bucket mapping governs the result
-- permanently. Putting the `-State` calls here means the accuracy literal
-- exists in exactly one place in the deployed system — this view — and no
-- client can express a different one, because no client sends an accuracy at
-- all. That is a structural guarantee rather than a documented convention.
--
-- Idempotency: `IF NOT EXISTS` on both objects. Re-applying is harmless; it
-- will NOT retro-fit changes onto existing objects. Changes ship as a new
-- numbered migration.

-- ---------------------------------------------------------------------------
-- Ingest table: the client's entire wire contract.
--
-- ENGINE = Null. It stores nothing and costs nothing; its only job is to give
-- the materialized view a block to trigger on. Its columns mirror
-- `bayou_core::MetricRow` field for field, so the Rust encoder has one obvious
-- shape to write and no aggregate-state machinery to reproduce.
--
-- `tenant_id` is deliberately ABSENT. It is a reserved constant ('default') in
-- v1 and the view supplies it, which keeps a value the client cannot vary out
-- of the hot path. When multi-tenancy lands it is added here and in the view
-- by a new migration.
--
-- No `str_uniq` input either: Phase 1's `MetricRow` carries a single `f64`, so
-- there is no string-valued metric to ingest yet. The view writes an empty
-- `uniq` state, which `countMerge(num_count) = 0` style reads can distinguish
-- from a real zero — that is exactly why `metrics` uses `AggregateFunction`
-- rather than `SimpleAggregateFunction`.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS metrics_ingest
(
    metric_id     UUID
                  COMMENT 'Data-compatible metric-version identity from Postgres.',
    bucket_ts     DateTime('UTC')
                  COMMENT 'Bucket start, ALREADY rounded by the engine. This table does no rounding.',
    granularity_s UInt32
                  COMMENT 'Bucket width in seconds, carried so a reader can tell what a bucket means.',
    label_hash    UInt128
                  COMMENT 'Engine-computed SipHash-2-4 reference 128 of the canonical label encoding. ClickHouse never recomputes it.',
    labels        Map(String, String)
                  COMMENT 'Full label set.',
    value         Float64
                  COMMENT 'One raw observation. The view aggregates; nothing is pre-aggregated client-side.'
)
ENGINE = Null
COMMENT 'Write-path entry point. Stores nothing; mv_metrics_ingest turns its blocks into aggregate states.';
