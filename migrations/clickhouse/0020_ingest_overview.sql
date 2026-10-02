-- Forward-only ingest-time summaries. Existing event-time data is not backfilled.

CREATE TABLE IF NOT EXISTS ingest_summary
(
    tenant_id LowCardinality(String),
    metric_id UUID,
    minute DateTime('UTC'),
    received SimpleAggregateFunction(sum, UInt64),
    accepted SimpleAggregateFunction(sum, UInt64),
    rejected SimpleAggregateFunction(sum, UInt64),
    unmatched SimpleAggregateFunction(sum, UInt64),
    evaluated SimpleAggregateFunction(sum, UInt64),
    filter_skipped SimpleAggregateFunction(sum, UInt64),
    filter_failed SimpleAggregateFunction(sum, UInt64),
    extraction_failed SimpleAggregateFunction(sum, UInt64),
    value_missed SimpleAggregateFunction(sum, UInt64),
    emitted SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (tenant_id, metric_id, minute)
TTL minute + toIntervalDay(30) DELETE
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS metric_summary
(
    tenant_id LowCardinality(String),
    metric_id UUID,
    minute DateTime('UTC'),
    observations AggregateFunction(count),
    series AggregateFunction(uniqCombined64(14), UInt128),
    last_seen SimpleAggregateFunction(max, DateTime('UTC'))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (tenant_id, metric_id, minute)
TTL minute + toIntervalDay(30) DELETE
SETTINGS index_granularity = 8192;

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest_summary TO metric_summary AS
SELECT tenant_id, metric_id, toStartOfMinute(now()) AS minute,
    countState() AS observations,
    uniqCombined64State(14)(label_hash) AS series,
    max(now()) AS last_seen
FROM metrics_ingest
GROUP BY tenant_id, metric_id, minute;

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest_strings_summary TO metric_summary AS
SELECT tenant_id, metric_id, toStartOfMinute(now()) AS minute,
    countState() AS observations,
    uniqCombined64State(14)(label_hash) AS series,
    max(now()) AS last_seen
FROM metrics_ingest_strings
GROUP BY tenant_id, metric_id, minute;
