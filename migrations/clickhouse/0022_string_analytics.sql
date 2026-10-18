-- Offline upgrade: stop ingestion. Existing string history remains incomplete.

ALTER TABLE metrics ADD COLUMN IF NOT EXISTS str_count AggregateFunction(count);

ALTER TABLE metrics ADD COLUMN IF NOT EXISTS str_top AggregateFunction(topK(20, 3, 'counts'), String);

ALTER TABLE metrics ADD COLUMN IF NOT EXISTS str_set AggregateFunction(uniqTheta, String);

ALTER TABLE metrics ADD COLUMN IF NOT EXISTS str_analytics_complete SimpleAggregateFunction(min, UInt8) DEFAULT 0;

DROP VIEW IF EXISTS mv_metrics_ingest_strings;

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest_strings TO metrics AS
SELECT
    tenant_id AS tenant_id,
    metric_id                    AS metric_id,
    bucket_ts                    AS bucket_ts,
    label_hash                   AS label_hash,
    max(granularity_s)           AS granularity_s,
    any(labels)                  AS labels,
    uniqCombinedState(14)(value) AS str_uniq,
    countState() AS str_count,
    topKState(20, 3, 'counts')(value) AS str_top,
    uniqThetaState(value) AS str_set,
    toUInt8(1) AS str_analytics_complete
FROM metrics_ingest_strings
GROUP BY tenant_id, metric_id, bucket_ts, label_hash;
