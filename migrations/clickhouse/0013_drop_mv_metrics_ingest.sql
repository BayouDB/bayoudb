-- 0013_drop_mv_metrics_ingest.sql
--
-- A materialized view cannot be altered in place. `CREATE OR REPLACE
-- MATERIALIZED VIEW ... TO` is a SYNTAX ERROR on this server (verified on
-- 26.3.17.56: `Code: 62`, `Expected one of: TEMPORARY, TABLE, ...`), so
-- drop-and-recreate is forced. 0016 recreates it.
--
-- *** THE WRITE-LOSS WINDOW OPENS HERE. ***
--
-- `metrics_ingest` is `ENGINE = Null`. With no view attached, rows inserted into
-- it are SILENTLY DISCARDED — there is nothing to receive them and no error to
-- see. Pause ingestion for the whole 0013–0017 span, not just around the
-- TRUNCATE. See plans/completed/metrics-aggregate-vocabulary.md § Operational order.

DROP VIEW IF EXISTS mv_metrics_ingest;
