# Phase 6 label-index evidence — 2026-07-30

ClickHouse `26.3.17.56`, migrated ephemeral database, one optimized part, 32,768 production-table rows and four 8,192-row granules. Rows were inserted through `metrics_ingest` and `mv_metrics_ingest`; no test DDL replaced the shipped schema.

The fixture deliberately makes independent value blooms insufficient: the first three granules contain `region=pc,platform=mobile`, the fourth contains 4,096 `platform=pc` rows, and the final 4,096 rows omit `platform`. Timestamps increase with row number so the production sort key clusters these groups into observable granules.

```sql
INSERT INTO metrics_ingest
SELECT
  '018f47a8-20cf-7af7-8f14-4fe57df0987b',
  toDateTime('2027-01-15 08:00:00') + number,
  30,
  toUInt128(number + 1),
  if(number < 24576,
     map('region','pc','platform','mobile'),
     if(number < 28672,
        map('region','us','platform','pc'),
        map('region','eu'))),
  toFloat64(1)
FROM numbers(32768);
OPTIMIZE TABLE metrics FINAL;
```

Predicates use Phase 6 semantics:

```sql
-- equals: presence + exact value + correlated pair bloom expression
mapContains(labels,'platform')
AND labels['platform']='pc'
AND has(
  arrayMap((k,v) -> concat(toString(length(k)),':',k,toString(length(v)),':',v),
           mapKeys(labels),mapValues(labels)),
  concat(toString(length('platform')),':','platform',toString(length('pc')),':','pc'))

-- not_equals: absence matches
NOT mapContains(labels,'platform') OR labels['platform']!='pc'

-- not_like: absence matches; present values use SQL LIKE
NOT mapContains(labels,'platform') OR labels['platform'] NOT LIKE 'p%'
```

Exact merged sums were:

| Predicate | Expected/actual |
| --- | ---: |
| equals `platform=pc` | 4,096 |
| not-equals `platform!=pc`, including missing | 28,672 |
| not-like `platform NOT LIKE 'p%'`, including missing | 28,672 |

`EXPLAIN indexes = 1` reported:

```text
equals
  idx_label_keys:   Granules 4/4
  idx_label_values: Granules 4/4
  idx_label_pairs:  Granules 1/4

not_equals
  idx_label_keys:   Granules 4/4
  idx_label_values: Granules 4/4
  combined:         Granules 4/4

not_like
  idx_label_keys:   Granules 4/4
```

Conclusion: the correlated pair index added by `0007` skips three granules for positive equality where separate value blooms cannot establish key/value correlation. `0008` materializes it for existing parts. Negative predicates return exact missing-key results but skip no granules on this accepted fixture; BayouDB does not describe them as accelerated. Absolute skipping remains distribution-dependent because labels are not part of the sort key.
