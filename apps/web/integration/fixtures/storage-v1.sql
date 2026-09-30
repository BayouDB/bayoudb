-- Frozen schema v1 fixture for the tenant migration regression.

CREATE TABLE IF NOT EXISTS metrics
(

    tenant_id     LowCardinality(String) DEFAULT 'default',

    metric_id     UUID,

    bucket_ts     DateTime('UTC'),

    label_hash    UInt128,


    granularity_s SimpleAggregateFunction(max, UInt32),

    labels        SimpleAggregateFunction(any, Map(String, String)),


    num_min       AggregateFunction(min, Float64),
    num_max       AggregateFunction(max, Float64),
    num_sum       AggregateFunction(sum, Float64),
    num_count     AggregateFunction(count),
    num_avg       AggregateFunction(avg, Float64),

    num_quantiles AggregateFunction(quantilesDD(0.01, 0.5), Float64),


    num_first AggregateFunction(argMin, Float64, Tuple(DateTime('UTC'), Float64)),
    num_last AggregateFunction(argMax, Float64, Tuple(DateTime('UTC'), Float64)),
    num_var AggregateFunction(varPop, Float64),
    str_uniq AggregateFunction(uniqCombined(14), String),
    INDEX idx_label_keys   mapKeys(labels)   TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_label_values mapValues(labels) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_label_pairs arrayMap((k, v) -> concat(toString(length(k)), ':', k, toString(length(v)), ':', v), mapKeys(labels), mapValues(labels)) TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket_ts)
ORDER BY (tenant_id, metric_id, bucket_ts, label_hash)
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS metrics_ingest
(
    metric_id     UUID,
    bucket_ts     DateTime('UTC'),
    granularity_s UInt32,
    label_hash    UInt128,
    labels        Map(String, String),
    value         Float64,
    event_ts DateTime('UTC')
)
ENGINE = Null;

CREATE TABLE IF NOT EXISTS metrics_ingest_strings
(
    metric_id     UUID,
    bucket_ts     DateTime('UTC'),
    granularity_s UInt32,
    label_hash    UInt128,
    labels        Map(String, String),
    value         String
)
ENGINE = Null;

CREATE TABLE IF NOT EXISTS event_key_samples
(
    sample_scope_kind Enum8('descriptor' = 1, 'unmatched' = 2),

    sample_scope_id   UUID,

    key_hash          UInt128,

    key_values        Map(String, String),

    sampled_at        DateTime64(3, 'UTC'),

    sample_id         UUID,

    payload           String,

    expires_at        DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(sampled_at)
PARTITION BY sample_scope_kind
ORDER BY (sample_scope_kind, sample_scope_id, key_hash)
TTL expires_at DELETE
SETTINGS index_granularity = 8192;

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
