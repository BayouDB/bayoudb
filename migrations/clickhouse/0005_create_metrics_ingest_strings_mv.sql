-- Omitted numeric target columns receive their empty AggregateFunction states.
-- This is essential: a STRING definition must leave numeric count/min/max/sum/
-- avg/quantiles empty rather than inserting a synthetic zero.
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
    'default'             AS tenant_id,
    metric_id             AS metric_id,
    bucket_ts             AS bucket_ts,
    label_hash            AS label_hash,
    max(granularity_s)    AS granularity_s,
    any(labels)           AS labels,
    uniqState(value)      AS str_uniq
FROM metrics_ingest_strings
GROUP BY metric_id, bucket_ts, label_hash;
