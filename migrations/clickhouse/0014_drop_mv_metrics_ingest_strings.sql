-- 0014_drop_mv_metrics_ingest_strings.sql
--
-- Both ingest views write `str_uniq`, so both must be gone before 0015 swaps
-- that column's estimator. Same in-place-alter impossibility as 0013; 0017
-- recreates this one.
--
-- The string write-loss window opens here and closes at 0017. Ingestion stays
-- paused across the whole span.
--
-- *** RUN `TRUNCATE TABLE metrics` AFTER THIS FILE AND BEFORE 0015. ***
--
-- The truncate is a deployment step, not a migration file, and its position
-- matters. 0015's `DROP COLUMN` mutates every part to remove the column data,
-- so truncating first leaves that mutation nothing to rewrite. Truncating after
-- 0015 works but pays a full-table rewrite for data that is about to be
-- deleted. The truncate itself is unavoidable: 0011's new states cannot be
-- backfilled (raw observations were never stored) and 0015 is a drop-and-add
-- that discards history regardless.

DROP VIEW IF EXISTS mv_metrics_ingest_strings;
