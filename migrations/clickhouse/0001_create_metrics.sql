-- 0001_create_metrics.sql
--
-- BayouDB metrics table: one wide, static, generic table for every metric.
--
-- Creating a metric definition MUST NOT issue DDL. Every metric — numeric or
-- string — lands in this table. A definition populates whichever aggregate
-- state columns its value type calls for and leaves the rest empty. Sparse
-- columns are near-free in ClickHouse; an untouched AggregateFunction column
-- stores an empty state, not a fabricated zero.
--
-- Rows arrive PRE-BUCKETED. The engine rounds the event timestamp to the
-- definition's granularity before writing; this table has no granularity
-- logic. `granularity_s` is carried on the row only so a reader can tell what
-- a bucket means.
--
-- Idempotency: CREATE TABLE IF NOT EXISTS. This file is safe to re-apply, but
-- it will NOT retro-fit changes onto an existing table. Any later change ships
-- as a new numbered migration containing ALTER statements.

CREATE TABLE IF NOT EXISTS metrics
(
    -- ---------------------------------------------------------------------
    -- Identity / sort key
    -- ---------------------------------------------------------------------

    -- Reserved for multi-tenancy; holds a constant ('default') in v1.
    -- It leads the sort key because ClickHouse can APPEND to a sort key under
    -- narrow conditions but can NEVER PREPEND. Retrofitting a leading
    -- tenant_id later means building a new table and re-inserting all history
    -- — the most expensive migration in the system. A constant column
    -- compresses to nothing and a constant sort-key prefix does no
    -- discriminating work, so the reservation costs approximately zero.
    tenant_id     LowCardinality(String) DEFAULT 'default'
                  COMMENT 'Reserved for multi-tenancy. Constant in v1.',

    -- String rather than UUID: the Postgres control plane has not fixed its
    -- identity scheme yet, and a breaking definition edit is expected to mint
    -- a NEW metric version rather than mutate in place — so identity may end
    -- up composite (definition id + version). String accommodates a UUID, an
    -- integer, a slug, or a composite; a fixed-width type would not. It is a
    -- sort-key column, so this is not cheaply reversible.
    metric_id     String
                  COMMENT 'Opaque metric-definition identity from Postgres.',

    -- Second resolution is sufficient: the finest granularity preset is 5s.
    bucket_ts     DateTime('UTC')
                  COMMENT 'Bucket start, already rounded by the engine.',

    -- 128-bit, and this is a CORRECTNESS requirement, not a performance one.
    -- label_hash does no work on reads — rollup never consults it. Its job is
    -- MERGES: AggregatingMergeTree collapses rows sharing a sort key, so
    -- label_hash is what makes two writes carrying the same
    -- (metric_id, bucket_ts, label set) recognise each other as one series.
    -- A collision therefore merges two unrelated series into one number that
    -- looks perfectly plausible, silently and irreversibly, with no artifact
    -- left to debug. At 64 bits that stops being negligible around 1e8
    -- distinct series. The extra 8 bytes are irrelevant next to the states.
    --
    -- The width is only half of it. The hash MUST be computed over a
    -- canonical, INJECTIVE encoding of the label map — length-prefixed, never
    -- delimiter-joined. Labels come from raw user-supplied JSON, so a
    -- delimiter-based encoding collides on reachable input and 128 bits buys
    -- nothing against it. The authoritative encoding and its golden vectors
    -- are in README.md; the Rust engine is the sole implementation, since
    -- ClickHouse never recomputes this value.
    label_hash    UInt128
                  COMMENT '128-bit hash of the full label set. Collision = silent series merge.',

    -- ---------------------------------------------------------------------
    -- Descriptive columns
    --
    -- Not aggregate states, but every row sharing the sort key carries an
    -- identical value by construction. SimpleAggregateFunction makes the
    -- merge behaviour explicit and deterministic instead of relying on
    -- AggregatingMergeTree's implicit "keep an arbitrary row's value".
    -- ---------------------------------------------------------------------

    granularity_s SimpleAggregateFunction(max, UInt32)
                  COMMENT 'Bucket width in seconds (5 / 30 / 60 / custom).',

    -- The FULL label set, always. Partial-label rollup is a query-time
    -- mapFilter over this map. No precomputed digest can substitute, because
    -- hashes do not compose: hash({region}) is not derivable from
    -- hash({platform, region}).
    labels        SimpleAggregateFunction(any, Map(String, String))
                  COMMENT 'Full label set. Partial rollup = query-time mapFilter over this.',

    -- ---------------------------------------------------------------------
    -- Numeric aggregate states
    --
    -- All AggregateFunction rather than SimpleAggregateFunction, deliberately.
    -- SimpleAggregateFunction(min, Float64) would be a byte or two smaller and
    -- marginally cheaper to read, but it cannot represent "absent": an
    -- unpopulated column would read as 0.0, indistinguishable from a genuine
    -- zero measurement. For a table where a string metric leaves every numeric
    -- column empty on every row, that ambiguity is unacceptable. An empty
    -- AggregateFunction state is unambiguously "this metric wrote no
    -- numerics", and countMerge(num_count) = 0 says so.
    --
    -- Write with the -State combinator, read with -Merge.
    -- ---------------------------------------------------------------------

    num_min       AggregateFunction(min, Float64),
    num_max       AggregateFunction(max, Float64),
    num_sum       AggregateFunction(sum, Float64),
    num_count     AggregateFunction(count),
    num_avg       AggregateFunction(avg, Float64),

    -- Percentile sketch: ONE mergeable state, not a column per percentile.
    -- A column per percentile would decide the available percentiles at write
    -- time, forever; required query shape 5 is "read p50 and p99 (and p999)
    -- from the same read".
    --
    -- VERIFIED EMPIRICALLY against this server (26.3.17.56): the level list
    -- baked into this column type is NOMINAL. quantilesDDMerge takes its own
    -- parameter list at read time and honours it, so any levels may be
    -- extracted from this state regardless of what is declared here. Only the
    -- FIRST parameter — relative accuracy 0.01 — is a property of the stored
    -- sketch, and it is fixed by the writer, not by this type.
    --
    -- WRITER DISCIPLINE: always build states as quantilesDDState(0.01, ...).
    -- The server silently ACCEPTS a state built with a different relative
    -- accuracy into this column -- no error, no type mismatch. The resulting
    -- corruption is PERMANENT (the sketch is written with the wrong bucket
    -- mapping and the original values are unrecoverable), it PROPAGATES
    -- THROUGH MERGES with the coarse mapping winning, and it is UNDETECTABLE
    -- SERVER-SIDE. Measured: true p50 4999.5 -> a correct 0.01 state reads
    -- 4965.3, a 0.2 state reads 5985.5, and the two MERGED read 5985.5.
    -- One bad writer permanently poisons every series it touches. Pin 0.01
    -- as a single constant in the engine with a test on it.
    --
    -- READ:  quantilesDDMerge(0.01, 0.5, 0.99, 0.999)(num_quantiles)
    --        (first arg = relative accuracy, rest = arbitrary levels)
    num_quantiles AggregateFunction(quantilesDD(0.01, 0.5), Float64)
                  COMMENT 'DDSketch, relative accuracy 0.01. Declared levels are nominal; read-time levels are arbitrary.',

    -- ---------------------------------------------------------------------
    -- String aggregate states
    -- ---------------------------------------------------------------------

    str_uniq      AggregateFunction(uniq, String)
                  COMMENT 'Approximate distinct count (hybrid HLL) for string-valued metrics.',

    -- ---------------------------------------------------------------------
    -- Data-skipping indices (required query shape 4: filter by label criteria)
    --
    -- Bloom filters over the map's keys and values. These serve
    -- mapContains(labels, 'k') and labels['k'] = 'v' style predicates without
    -- promoting any label to a discrete column, which the static-schema rule
    -- forbids anyway.
    -- ---------------------------------------------------------------------

    INDEX idx_label_keys   mapKeys(labels)   TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_label_values mapValues(labels) TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = AggregatingMergeTree
-- Monthly. Late arrival is explicitly unbounded in this design, so events may
-- write into arbitrarily old buckets. Monthly keeps the total partition count
-- bounded, and keeps a batch spanning a time range from shattering into many
-- single-partition write groups (the engine groups rows by partition before
-- writing).
PARTITION BY toYYYYMM(bucket_ts)
ORDER BY (tenant_id, metric_id, bucket_ts, label_hash)
-- NO TTL IN V1. Retention is a product decision that has not been made yet.
-- When it is, it ships as a new numbered migration with an ALTER TABLE ... TTL.
SETTINGS index_granularity = 8192;
