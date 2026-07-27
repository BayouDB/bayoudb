# ClickHouse migrations

Plain, ordered SQL. **There is no migration tool.** These files are applied by
hand (or by whatever runner we eventually choose) in filename order.

```
0001_create_metrics.sql
0002_....sql
```

## Conventions

- **Ordering is the filename.** Four-digit zero-padded prefix, applied
  ascending. Never renumber a file that has been applied anywhere.
- **One statement per file** unless the statements are inseparable. The apply
  commands below post the whole file as a single query, which is what the HTTP
  interface expects.
- **Unqualified table names.** No file names a database. The database is chosen
  by the caller (`--database` / `?database=`), so the deployment's
  `CLICKHOUSE_DB` stays the single source of truth. The database itself is
  created by the ClickHouse container from `CLICKHOUSE_DB` in `.env`; migrations
  do not create it.
- **Idempotent-safe**, not idempotent. Files use `IF NOT EXISTS` /
  `IF EXISTS` so re-applying is harmless. That is *not* the same as being
  self-updating: re-running `0001` against an existing `metrics` table will
  silently do nothing. **Changes ship as a new numbered file containing
  `ALTER` statements**, never as an edit to an already-applied file.
- **Forward only.** No down-migrations. Reversing a change means writing the
  next numbered file.

## Applying them

Credentials come from `.env` (see `.env.example`).

### curl against the HTTP port (8123)

The container binds IPv4 only — use `127.0.0.1`, not `localhost`, or the
connection will hang.

```sh
set -a; . ./.env; set +a

for f in migrations/clickhouse/[0-9]*.sql; do
  echo "applying $f"
  curl -sS --fail-with-body \
    -u "$CLICKHOUSE_USER:$CLICKHOUSE_PASSWORD" \
    "http://127.0.0.1:${CLICKHOUSE_HTTP_PORT}/?database=${CLICKHOUSE_DB}" \
    --data-binary "@$f" || exit 1
done
```

A successful DDL statement returns an empty body. Anything else is an error —
`--fail-with-body` makes curl exit non-zero and print the server's message.

### clickhouse-client against the native port (9000)

```sh
set -a; . ./.env; set +a

for f in migrations/clickhouse/[0-9]*.sql; do
  echo "applying $f"
  clickhouse-client \
    --host 127.0.0.1 --port "${CLICKHOUSE_NATIVE_PORT}" \
    --user "${CLICKHOUSE_USER}" --password "${CLICKHOUSE_PASSWORD}" \
    --database "${CLICKHOUSE_DB}" \
    --queries-file "$f" || exit 1
done
```

Or, without a local client binary, through the running container:

```sh
docker compose exec -T clickhouse clickhouse-client \
  --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" \
  --database "$CLICKHOUSE_DB" < migrations/clickhouse/0001_create_metrics.sql
```

### Verifying

```sh
curl -sS -u "$CLICKHOUSE_USER:$CLICKHOUSE_PASSWORD" \
  "http://127.0.0.1:8123/?database=$CLICKHOUSE_DB" \
  --data-binary "SHOW CREATE TABLE metrics FORMAT TSVRaw"
```

## Writing to `metrics`

The engine writes one row per `(tenant_id, metric_id, bucket_ts, label_hash)`
with aggregate **states**, built with the `-State` combinator. Reads use
`-Merge`. Rows are already bucketed when they arrive; the table has no
granularity logic.

### `label_hash`

`label_hash` is what makes two writes of the same series collapse into one row
during a background merge. It must therefore be **stable across processes and
across restarts**, and it must be computed over a **canonical** encoding of the
label map so that key ordering cannot change the result.

The canonical form used in verification is: for each entry, `key \0 value`;
sort those strings; join with `\n`; SipHash-128 the result. Expressed in
ClickHouse (the engine computes the same thing in Rust):

```sql
reinterpretAsUInt128(sipHash128(
  arrayStringConcat(
    arraySort(arrayMap((k, v) -> concat(k, '\0', v), mapKeys(labels), mapValues(labels))),
    '\n')))
```

Two writes of the same label set in different key order must produce the same
`label_hash` — that property is verified in the task report.

Note that `label_hash` is *not* globally unique to a series: two different
metrics with identical labels share a hash. That is fine and intended, because
`metric_id` precedes `label_hash` in the sort key.

### Percentiles

`num_quantiles` stores a DDSketch state at **relative accuracy 0.01**.

- **Write:** `quantilesDDState(0.01, 0.5)(value)`
- **Read:** `quantilesDDMerge(0.01, <any levels...>)(num_quantiles)`

The level list baked into the column type is **nominal**. `quantilesDDMerge`
takes its own levels at read time and honours them, so p50, p99 and p999 all
come out of the one stored state in a single query. Only the first parameter —
the relative accuracy — describes the stored sketch.

**Writer discipline:** always build states with relative accuracy `0.01`. The
server silently accepts a state built at a *different* relative accuracy into
this column without raising an error, and mixing accuracies would corrupt the
sketch's bucket mapping invisibly.

### Sparse columns

A numeric metric leaves `str_uniq` empty; a string metric leaves every `num_*`
column empty. Write the unused ones as empty states (e.g.
`minStateIf(v, 1 = 0)`), not as zeros. All aggregate columns are
`AggregateFunction` rather than `SimpleAggregateFunction` precisely so that
"not written" is representable and distinguishable from a genuine `0`.

## Example read

```sql
SELECT
    toStartOfInterval(bucket_ts, INTERVAL 5 MINUTE)     AS bucket,
    mapFilter((k, v) -> (k = 'region'), labels)         AS series,
    countMerge(num_count)                               AS observations,
    minMerge(num_min)                                   AS min,
    maxMerge(num_max)                                   AS max,
    sumMerge(num_sum)                                   AS sum,
    avgMerge(num_avg)                                   AS avg,
    quantilesDDMerge(0.01, 0.5, 0.99, 0.999)(num_quantiles) AS p50_p99_p999
FROM metrics
WHERE tenant_id = 'default'
  AND metric_id = 'checkout_latency'
  AND bucket_ts >= now() - INTERVAL 1 HOUR
  AND labels['region'] = 'us-east'
GROUP BY bucket, series
ORDER BY bucket;
```

The `labels['region'] = ...` predicate is served by the `idx_label_values`
bloom filter; `mapContains(labels, 'region')` is served by `idx_label_keys`.
Partial-label rollup is the `mapFilter` in the `GROUP BY` — it happens at query
time over the full stored map, because hashes do not compose and no
precomputed digest can substitute for it.
