-- 0017_recreate_mv_metrics_ingest_strings.sql
--
-- Recreates the string write path's materialized view, dropped by 0014, naming
-- `str_uniq`'s new estimator. This file replaces 0005 as the live definition.
--
-- The explicit target-column list is carried across from 0005 verbatim and is
-- load-bearing: omitted numeric target columns receive their empty
-- AggregateFunction states, so a STRING definition leaves
-- count/min/max/sum/avg/quantiles — and now first/last/var — empty rather than
-- inserting a synthetic zero. `metrics_ingest_strings` gains no `event_ts`;
-- the string lane populates no gauge or dispersion state.
--
-- `uniqCombinedState(14)` must agree with 0015's column type and with the
-- `uniqCombinedMerge(14)` read in `apps/web/lib/query/sql.ts`.

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest_strings TO metrics
(
    tenant_id,
    metric_id,
    bucket_ts,
    label_hash,
    granularity_s,
    labels,
    str_uniq
) AS
SELECT
    'default'                    AS tenant_id,
    metric_id                    AS metric_id,
    bucket_ts                    AS bucket_ts,
    label_hash                   AS label_hash,
    max(granularity_s)           AS granularity_s,
    any(labels)                  AS labels,
    uniqCombinedState(14)(value) AS str_uniq
FROM metrics_ingest_strings
GROUP BY metric_id, bucket_ts, label_hash;
