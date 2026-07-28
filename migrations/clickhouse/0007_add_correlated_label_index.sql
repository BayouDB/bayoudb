-- Positive equality needs key/value correlation; separate key and value blooms can
-- both match different entries in one map. Length-prefixing keeps the pair
-- encoding injective for arbitrary user label text. Negative predicates cannot
-- be accelerated soundly by a bloom filter and do not use this index.
ALTER TABLE metrics ADD INDEX IF NOT EXISTS idx_label_pairs arrayMap((k, v) -> concat(toString(length(k)), ':', k, toString(length(v)), ':', v), mapKeys(labels), mapValues(labels)) TYPE bloom_filter(0.01) GRANULARITY 1
