-- Apply while ingestion is stopped. Tenant identities are supplied by authenticated producer keys.
DROP VIEW IF EXISTS mv_metrics_ingest;

DROP VIEW IF EXISTS mv_metrics_ingest_strings;

ALTER TABLE metrics MODIFY COLUMN tenant_id REMOVE DEFAULT;

ALTER TABLE metrics_ingest ADD COLUMN tenant_id LowCardinality(String) FIRST;

ALTER TABLE metrics_ingest_strings ADD COLUMN tenant_id LowCardinality(String) FIRST;

RENAME TABLE event_key_samples TO event_key_samples_before_tenancy;

CREATE TABLE IF NOT EXISTS event_key_samples
(
    tenant_id LowCardinality(String),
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
ORDER BY (tenant_id, sample_scope_kind, sample_scope_id, key_hash)
TTL expires_at DELETE
SETTINGS index_granularity = 8192;

INSERT INTO event_key_samples SELECT 'default', * FROM event_key_samples_before_tenancy;

DROP TABLE event_key_samples_before_tenancy;

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest TO metrics AS
SELECT
    tenant_id AS tenant_id,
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
GROUP BY tenant_id, metric_id, bucket_ts, label_hash;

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
    tenant_id AS tenant_id,
    metric_id                    AS metric_id,
    bucket_ts                    AS bucket_ts,
    label_hash                   AS label_hash,
    max(granularity_s)           AS granularity_s,
    any(labels)                  AS labels,
    uniqCombinedState(14)(value) AS str_uniq
FROM metrics_ingest_strings
GROUP BY tenant_id, metric_id, bucket_ts, label_hash;
