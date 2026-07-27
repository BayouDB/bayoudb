-- String observations use a separate RowBinary lane so a string can never be
-- interpreted as Float64 and string rows do not fabricate numeric states.
CREATE TABLE IF NOT EXISTS metrics_ingest_strings
(
    metric_id     UUID,
    bucket_ts     DateTime('UTC'),
    granularity_s UInt32,
    label_hash    UInt128,
    labels        Map(String, String),
    value         String
)
ENGINE = Null
COMMENT 'String write-path entry point; mv_metrics_ingest_strings builds uniq states.';
