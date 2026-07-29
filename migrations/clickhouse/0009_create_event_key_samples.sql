-- 0009_create_event_key_samples.sql
--
-- The event catalog: ONE retained payload per distinct event identity.
--
-- This table replaces `event_samples`, which was a time series of samples —
-- "the last N payloads that happened to arrive". That is the wrong shape for
-- what sampling is for. A descriptor keyed on `eventName` matches many
-- DIFFERENT events, and a time-ordered trickle of its payloads shows whichever
-- ones were busiest, not one of each. What an author needs is one real example
-- of each event identity the system can see. So the unit of storage here is a
-- KEY COMBINATION, not an interval:
--
--   descriptor scope -- the tuple of values at that descriptor's key selectors,
--                       in declared order. eventName=checkout,appName=web and
--                       eventName=refund,appName=web are separate entries.
--   unmatched scope  -- the event's SHAPE: top-level field names paired with
--                       their JSON type names, sorted.
--
-- The consequence is the point: row count is observed key-combination
-- cardinality, which the operator declared by choosing key selectors, rather
-- than event volume, which is unbounded. `0006_create_event_samples.sql` is
-- superseded; `0010_drop_event_samples.sql` removes the old table, in a
-- separate file because the HTTP interface takes one statement per query.
--
-- Idempotency: CREATE TABLE IF NOT EXISTS. Safe to re-apply, but it will NOT
-- retro-fit changes onto an existing table. Later changes ship as a new
-- numbered migration containing ALTER statements.

CREATE TABLE IF NOT EXISTS event_key_samples
(
    -- Which kind of scope this combination belongs to. Also the partition key;
    -- see below.
    sample_scope_kind Enum8('descriptor' = 1, 'unmatched' = 2)
                      COMMENT 'Descriptor scope or the deployment-wide unmatched scope.',

    -- Descriptor UUID, or the deployment's stable unmatched sample_scope_id.
    sample_scope_id   UUID
                      COMMENT 'Descriptor UUID, or the configured unmatched scope id.',

    -- The identity of one event instance within its scope, and the reason this
    -- table is a catalog rather than a log.
    --
    -- 128-bit, and this is a CORRECTNESS requirement for the same reason
    -- `metrics.label_hash` is 128-bit: this column is in the sort key, so
    -- ReplacingMergeTree treats two rows sharing it as the SAME combination and
    -- keeps only one. A collision therefore discards a real, distinct event
    -- identity and silently replaces it with an unrelated payload — the author
    -- sees a plausible example of an event that never looked like that, with no
    -- artifact left to debug.
    --
    -- The width is only half of it. The hash is computed over a canonical,
    -- INJECTIVE, length-prefixed encoding of (path, type tag, value text)
    -- triples -- never delimiter-joined, because key values come from raw
    -- user-supplied JSON and can contain any byte a delimiter could use.
    -- SipHash-2-4, 128-bit REFERENCE construction, all-zero 16-byte key,
    -- digest read little-endian: exactly `LabelSet::label_hash`, for exactly
    -- that reason. `bayou_core::sample_key` is the sole implementation and its
    -- frozen encoding is documented there; ClickHouse never recomputes it.
    key_hash          UInt128
                      COMMENT '128-bit hash of the key tuple. Collision = a distinct event identity silently replaced.',

    -- The key tuple in readable form: path -> JSON-encoded scalar (descriptor
    -- scope) or path -> JSON-encoded type name (unmatched scope). Paths are the
    -- dotted, unprefixed form the control plane uses (`payload.region`, not
    -- `$.payload.region`).
    --
    -- Stored rather than derived so the control plane can offer "these are the
    -- key fields, these are their observed values, pick a combination" — and
    -- derive the catalog's facets — WITHOUT reading a single payload. Values
    -- keep their JSON encoding, so the string "1" and the number 1 read back as
    -- distinct entries instead of one plausible-looking merged one.
    key_values        Map(String, String)
                      COMMENT 'Key path -> JSON-encoded scalar (descriptor) or type name (unmatched).',

    -- Millisecond resolution, and the ReplacingMergeTree version column: the
    -- newest sample for a combination is the one that survives a merge.
    sampled_at        DateTime64(3, 'UTC')
                      COMMENT 'When this payload was captured. Also the replacement version.',

    sample_id         UUID
                      COMMENT 'Identity of this individual capture, for tracing a specific write.',

    -- The original per-element JSON TEXT from the RawValue boundary, never a
    -- re-serialization of a parsed value: that preserves decimal and lexical
    -- representation and avoids the known Zen `Variable` serde truncation trap.
    -- Capped at 1 MiB by the engine; an oversize event is skipped and counted,
    -- never truncated.
    payload           String
                      COMMENT 'Verbatim original event JSON text. Never truncated; oversize events are skipped instead.',

    -- Row-level expiry computed by the engine from the scope's configured
    -- retention, so a per-scope TTL needs no DDL. Changing a scope's TTL
    -- affects only rows written afterward.
    expires_at        DateTime64(3, 'UTC')
                      COMMENT 'Engine-computed expiry from the scope TTL. Drives the row TTL below.'
)
-- ---------------------------------------------------------------------------
-- ReplacingMergeTree(sampled_at) is what makes this a catalog and not a log.
--
-- A newer sample for the same (kind, scope, key_hash) REPLACES the older one at
-- merge time, so storage tracks live-combination cardinality instead of
-- cardinality x time. That is the whole invariant this table exists to hold,
-- and the two settings below are load-bearing consequences of it.
-- ---------------------------------------------------------------------------
ENGINE = ReplacingMergeTree(sampled_at)
-- PARTITION BY THE SCOPE KIND, NOT THE MONTH. This is not a tuning choice and
-- must not be "corrected" to toYYYYMM(sampled_at) to match `metrics`.
-- Replacement in ReplacingMergeTree is PER-PARTITION: parts from different
-- partitions never merge, so rows with the same sort key in different
-- partitions both survive, forever. Partitioning by month would therefore
-- retain one row per combination PER MONTH — the row count silently becomes
-- cardinality x months, the "one payload per identity" invariant is quietly
-- gone, and nothing errors. The scope kind is a two-valued expression, so it
-- yields exactly two partitions and every row for a combination always lands
-- in the same one.
--
-- No retention story is lost by not partitioning on time: retention here is
-- row-level `TTL expires_at` (below), driven by each row's own engine-computed
-- expiry, because TTL is per scope and per row rather than per calendar month.
PARTITION BY sample_scope_kind
ORDER BY (sample_scope_kind, sample_scope_id, key_hash)
-- ---------------------------------------------------------------------------
-- READERS MUST RESOLVE DUPLICATES THEMSELVES. Merges are asynchronous and
-- ClickHouse offers NO guarantee about when — or whether — one has happened, so
-- two rows for one combination is a temporary and entirely CORRECT state.
--
-- Every read of this table therefore groups by key_hash and picks the newest
-- row explicitly:
--
--     SELECT key_hash,
--            argMax(key_values, sampled_at)  AS key_values,
--            argMax(payload,    sampled_at)  AS payload,
--            max(sampled_at)                 AS sampled_at
--     FROM event_key_samples
--     WHERE sample_scope_kind = {kind:String} AND sample_scope_id = {id:UUID}
--     GROUP BY key_hash
--
-- NEVER a bare SELECT — it double-counts an unmerged combination. And NEVER
-- FINAL: it forces merge-on-read across the whole selected range, which turns a
-- picker query into a full scan, and it is the exact thing argMax already does
-- correctly and cheaply. `FINAL` in a query against this table is a bug.
-- ---------------------------------------------------------------------------
TTL expires_at DELETE
SETTINGS index_granularity = 8192;
