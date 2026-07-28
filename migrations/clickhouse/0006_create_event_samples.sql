CREATE TABLE IF NOT EXISTS event_samples
(
    sample_scope_kind Enum8('descriptor' = 1, 'unmatched' = 2),
    sample_scope_id UUID,
    sampled_at DateTime64(3, 'UTC'),
    sample_id UUID,
    payload String,
    expires_at DateTime64(3, 'UTC')
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(sampled_at)
ORDER BY (sample_scope_kind, sample_scope_id, sampled_at, sample_id)
TTL expires_at DELETE
SETTINGS index_granularity = 8192;
