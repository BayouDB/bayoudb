CREATE TABLE IF NOT EXISTS event_archive
(
    tenant_id LowCardinality(String),
    descriptor_id UUID,
    received_at_ms Int64,
    event_id UUID,
    expires_at_ms Int64,
    payload String
)
ENGINE = MergeTree
PARTITION BY toDate(fromUnixTimestamp64Milli(received_at_ms, 'UTC'))
ORDER BY (tenant_id, descriptor_id, received_at_ms, event_id)
TTL toDateTime(intDiv(expires_at_ms + 999, 1000), 'UTC') DELETE
SETTINGS index_granularity = 8192;
