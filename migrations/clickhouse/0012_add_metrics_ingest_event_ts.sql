-- 0012_add_metrics_ingest_event_ts.sql
--
-- The numeric ingest lane gains the unrounded event timestamp, which
-- `mv_metrics_ingest` (0016) needs to order `num_first` / `num_last` by. The
-- engine already computes it and throws it away: `extract_row` passes
-- `event_unix_seconds` into `bucket_start(...)` and keeps only the rounded
-- result. This column is what carries it through.
--
-- `metrics_ingest` is `ENGINE = Null`, so this stores nothing and rewrites
-- nothing; it exists to widen the write path's wire contract. `RowBinary` is
-- positional and the writer names its columns explicitly in the INSERT, so
-- adding a column here does not shift what existing bytes mean — but the Rust
-- encoder and `INSERT_COLUMNS` must gain it in the same pass.
--
-- `metrics_ingest_strings` deliberately does NOT gain this column: the string
-- lane populates no gauge or dispersion state.

ALTER TABLE metrics_ingest
    ADD COLUMN IF NOT EXISTS event_ts DateTime('UTC')
        COMMENT 'Unrounded observation timestamp, whole seconds. Ordering key half of num_first/num_last; bucket_ts stays the rounded one.';
