# ClickHouse migrations

Plain, ordered SQL. **There is no migration tool.** These files are applied by
hand (or by whatever runner we eventually choose) in filename order.

```
0001_create_metrics.sql
0002_create_metrics_ingest.sql
0003_create_metrics_ingest_mv.sql
0004_create_metrics_ingest_strings.sql
0005_create_metrics_ingest_strings_mv.sql
0006_create_event_samples.sql
0007_add_correlated_label_index.sql
0008_materialize_correlated_label_index.sql
0009_create_event_key_samples.sql
0010_drop_event_samples.sql
0011_add_metrics_gauge_dispersion_columns.sql
0012_add_metrics_ingest_event_ts.sql
0013_drop_mv_metrics_ingest.sql
0014_drop_mv_metrics_ingest_strings.sql
0015_swap_str_uniq_to_uniq_combined.sql
0016_recreate_mv_metrics_ingest.sql
0017_recreate_mv_metrics_ingest_strings.sql
0018_mark_descriptor_timestamp_default_cutover.sql
```

## Conventions

- **Ordering is the filename.** Four-digit zero-padded prefix, applied
  ascending. Never renumber a file that has been applied anywhere.
- **Exactly one statement per file. No exceptions, and there is no escape
  hatch.** The apply commands below post the whole file as a single query, and
  ClickHouse's HTTP interface rejects a multi-statement body outright with
  `Code: 62 (SYNTAX_ERROR)`. This is not a style preference: `bayou-testkit`
  applies these same files the same way to build every integration test's
  database, so a file with two statements in it fails **every** test in the
  workspace, with a syntax error pointing at the schema rather than at the file
  that broke it. Two objects that must be created together ship as two numbered
  files — 0002/0003 and the typed string lane in 0004/0005 are exactly that case.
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
- **0008 is a one-time historical materialization.** Replaying it starts another
  full-table mutation. `just migrate` therefore skips it unless
  `BAYOU_MATERIALIZE_LABEL_INDEX=1`; set that flag exactly once for each
  existing database after 0007, wait for `system.mutations` to finish, then
  record the deployment migration as applied. Fresh empty test databases may
  apply it normally.
- **0013–0017 is one operational span, not five independent files.** 0013 and
  0014 drop both ingest materialized views; a view cannot be altered in place
  (`CREATE OR REPLACE MATERIALIZED VIEW ... TO` is `Code: 62` on this server),
  and `metrics_ingest` is `ENGINE = Null`, so while a view is absent every row
  inserted into its source table is **silently discarded** — no error, nothing
  to see. **Pause ingestion across the whole 0013–0017 span.** Between 0014 and
  0015, run `TRUNCATE TABLE metrics`: it is a deployment step rather than a
  migration file, it is unavoidable (0011's states cannot be backfilled and
  0015 discards `str_uniq` history regardless), and truncating *before* 0015
  leaves its `DROP COLUMN` mutation nothing to rewrite. Fresh empty databases —
  every integration test — need no truncate and no pause.
- **A superseded file carries `-- SUPERSEDED-BY: <file>` and every runner skips
  it.** 0013/0014 drop the views 0003/0005 created and 0016/0017 recreate them,
  so replaying 0003 or 0005 is wasted work on a fresh database and a hard
  failure on a migrated one: ClickHouse type-checks a
  `CREATE ... TO metrics AS SELECT` even when `IF NOT EXISTS` would skip the
  creation, and `uniqState` no longer converts to the `uniqCombined(14)` column
  0015 installed (`Code: 70 CANNOT_CONVERT_TYPE`). The marker lives inside the
  file rather than in a skip list, so `just migrate`, `bayou-testkit`, and the
  loops below all obey one rule. Adding it is the only permitted edit to an
  applied file: it changes no statement.
- **0018 is a marker whose truncates live in the runner, applied exactly once.**
  The Postgres cutover `0011_descriptor_timestamp_defaults.sql` discards every
  descriptor, metric definition, and version row, so every `metric_id` in
  `metrics` and every `sample_scope_id` in `event_key_samples` afterwards names
  an identity that no longer exists — aggregates and retained samples that can
  never be joined back to anything. `just migrate` therefore checks
  `system.tables` for `descriptor_timestamp_default_cutover` immediately before
  applying 0018 and, only when it is absent, issues `TRUNCATE TABLE IF EXISTS
  metrics` and `TRUNCATE TABLE IF EXISTS event_key_samples` as two separate
  requests. The marker table's existence is the "already reset" record, so a
  second `just migrate` deletes nothing and post-cutover data is safe. The
  truncates cannot live inside the file: one statement per file is a hard rule,
  and a replayed truncate would delete new data on every run. The
  `ENGINE = Null` ingest tables retain no rows and are deliberately untouched.
  Fresh integration databases are already empty and just create the marker; a
  full local purge remains `just reset`.

### Phase 2 metric identity cutover

Before any production data, Phase 2 settled `metric_id` as the UUID of a
data-compatible definition version and corrected 0001/0002 from `String` to
`UUID`. This is the one pre-production exception to the already-applied-file
rule above. `metric_id` is in the sort key, so `IF NOT EXISTS` cannot retrofit
an existing development table: drop `mv_metrics_ingest_strings`,
`metrics_ingest_strings`, `mv_metrics_ingest`, `metrics_ingest`, and `metrics`
(in that dependency order), then reapply 0001–0005. Do not do that after
production writes; that case requires replacement tables and a deliberate
history migration.

## Applying them

Credentials come from `.env` (see `.env.example`).

### curl against the HTTP port (8123)

The container binds IPv4 only — use `127.0.0.1`, not `localhost`, or the
connection will hang.

```sh
set -a; . ./.env; set +a

for f in migrations/clickhouse/[0-9]*.sql; do
  grep -q '^-- SUPERSEDED-BY:' "$f" && { echo "skipping superseded $f"; continue; }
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
  grep -q '^-- SUPERSEDED-BY:' "$f" && { echo "skipping superseded $f"; continue; }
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
during a background merge. It must therefore be **stable across processes,
across restarts, across platforms, and across releases**, and it must be
computed over a **canonical, injective** encoding of the label map.

**ClickHouse never computes or recomputes this hash.** It only stores and
compares the `UInt128` the engine wrote. So the hash needs to be self-consistent
*within the Rust engine* and nothing more. Any SQL expression shown in this
repo is **illustrative only — it is not a compatibility target**, and nobody
should spend effort keeping a SQL implementation bit-compatible with the engine
forever. The Rust implementation is the specification; the golden vectors below
are the conformance test.

#### Canonical encoding (authoritative)

1. Take the label set as (key, value) pairs.
2. Sort entries by key, comparing **raw UTF-8 bytes** — not chars, not locale
   collation.
3. Emit, in order:
   - `u32` little-endian: number of entries
   - for each entry: `u32` LE byte-length of key, the key's UTF-8 bytes,
     `u32` LE byte-length of value, the value's UTF-8 bytes
4. Hash the resulting byte string with **SipHash-2-4, 128-bit output, in the
   *reference* construction, with an all-zero 16-byte key** (`k0 = 0`,
   `k1 = 0`). Interpret the 16 output bytes as a **little-endian `u128`** to
   get the `label_hash` value.

**Say "reference" and mean it — there are two incompatible 128-bit SipHash
constructions in the wild.** The reference construction is the one from the
upstream SipHash reference implementation (`siphash.c` with `outlen = 16`,
which XORs `0xee` into `v1` at init and `v2` before the first finalization,
then `0xdd` into `v1` for the second). Various projects ship an older,
non-standard 128-bit variant alongside it — ClickHouse itself exposes both,
as `sipHash128Reference` (matches these vectors) and `sipHash128` (does not).
The wrong choice produces confident, plausible-looking, entirely different
hashes:

| Input | `sipHash128Reference` (correct) | `sipHash128` (wrong) |
| --- | --- | --- |
| canonical encoding of `{'a':'x','b':'y'}` | `CE9DC9D9…B3E91CAF` | `A487ED80…6A890738` |
| canonical encoding of `{'platform':'pc','region':'us-east'}` | `12C8450F…FA71F7E4` | `7E175AEC…CE876F83` |

In Rust, reach for **`siphasher::sip128::SipHasher24`** from the [`siphasher`]
crate (its `Hasher128::hash128` output is the reference construction). Do not
use a default-constructed hasher from a general-purpose crate — `std`'s
`DefaultHasher`/`RandomState` is explicitly unsuitable, because its key is not
guaranteed stable across releases and is randomly seeded per process. A hash
that changes across a deploy silently forks every series in the database.

Whatever you pick, the golden vectors below are the acceptance test. If they
pass, the variant is right; if they fail, no amount of "but it's SipHash-2-4"
matters.

[`siphasher`]: https://crates.io/crates/siphasher

**Why length-prefixing, and why it must not be "simplified" away.** An earlier
version of this spec joined entries with delimiters (`key \0 value`, joined
with `\n`). Delimiters are **not injective** when the delimiter bytes can also
appear inside a key or value, and labels are extracted from raw user-supplied
JSON, so they can. That encoding collides deterministically:

```
{'a':'x','b':'y'}    and    {'a':'x\nb\0y'}
```

serialize to identical bytes and therefore to an identical hash. Two unrelated
series would merge into one plausible-looking number, silently and
irreversibly — exactly the failure that motivated a 128-bit hash in the first
place. **128 bits buys nothing against an encoding that collides by
construction.** Length prefixes remove the delimiter entirely: the reader knows
how many bytes to consume before it reads them, so no byte sequence inside a
key or value can be mistaken for structure. That is what makes the encoding
injective. Do not replace it with separators.

Note also that a test which only checks *key-order stability* will pass with
this bug present. Test injectivity explicitly, using the colliding pair above.

#### Golden vectors

Conformance tests for the Rust implementation. Each row gives the canonical
encoding of a label set and the resulting hash in **both radixes**: the raw
16-byte digest as hex (convenient for a Rust unit test, which sees bytes) and
the same value as the decimal `u128` (convenient for a ClickHouse cross-check,
where `label_hash` prints as an integer). They are the same number — hex is the
digest in output-byte order, decimal is that byte string read as a
little-endian `u128`.

These vectors have been reproduced by three independent implementations (see
the task report).

| Label set | Canonical encoding (hex) | Digest (hex) | `label_hash` (decimal `u128`) |
| --- | --- | --- | --- |
| `{}` | `00000000` | `5566204992CC0B718EF957AE8955FFDD` | `295085157680424110555275159702207489621` |
| `{'a':'x','b':'y'}` | `020000000100000061010000007801000000620100000079` | `CE9DC9D903BB5ACA361CD249B3E91CAF` | `232765023580524407200334433242952867278` |
| `{'b':'y','a':'x'}` | `020000000100000061010000007801000000620100000079` | `CE9DC9D903BB5ACA361CD249B3E91CAF` | `232765023580524407200334433242952867278` |
| `{'a':'x\nb\0y'}` | `01000000010000006105000000780A620079` | `6A24B956E3C5F6E425BF41E78845E896` | `200590222571780734968631311739137893482` |
| `{'platform':'pc','region':'us-east'}` | `0200000008000000706C6174666F726D02000000706306000000726567696F6E0700000075732D65617374` | `12C8450F324813D113A91A4FFA71F7E4` | `304348792106826308943842794479267727378` |

Rows 2 and 3 must be **equal** (key order is not significant). Rows 2 and 4
must **differ** (this is the collision case; if they match, the encoding is
broken).

Note that `label_hash` is *not* globally unique to a series: two different
metrics with identical labels share a hash. That is fine and intended, because
`metric_id` precedes `label_hash` in the sort key.

### Label-filter indices

`0007` adds a correlated length-prefixed key/value bloom expression used only by positive membership predicates, and `0008` materializes it for existing parts. Positive membership renders `hasAny(pairs, requested_pairs)`, which prunes granules holding none of the requested pairs; live `EXPLAIN indexes = 1` shows `idx_label_pairs` at 0/4 granules for a value present in no granule. The original independent key/value blooms remain useful for key/value existence, but cannot prove that a key and value belong to the same map entry. Bloom filters do not accelerate `not_in` or `not_like`; do not claim negative-predicate skipping without live `EXPLAIN indexes = 1` evidence.

## Percentiles

`num_quantiles` stores a DDSketch state at **relative accuracy 0.01**.

- **Write:** `quantilesDDState(0.01, 0.5)(value)`
- **Read:** `quantilesDDMerge(0.01, <any levels...>)(num_quantiles)`

The level list baked into the column type is **nominal**. `quantilesDDMerge`
takes its own levels at read time and honours them, so p50, p99 and p999 all
come out of the one stored state in a single query. Only the first parameter —
the relative accuracy — describes the stored sketch.

**Writer discipline — always build states with relative accuracy `0.01`.**
This is not a style preference. The relative accuracy is a property of the
stored sketch's bucket mapping, and:

- The server **silently accepts** a state built at a different relative
  accuracy into this column. No error, no warning, no type mismatch.
- The damage is **permanent**. The state is written with the wrong bucket
  mapping; the original values are gone and cannot be recovered from it.
- It **propagates through merges**, and the coarse mapping wins. Measured on
  this schema: over a population whose true p50 is `4999.5`, a correct `0.01`
  state reads `4965.3`, a `0.2` state reads `5985.5`, and the two states
  **merged together** read `5985.5` — the bad state's mapping governs the
  merged result entirely.
- It is **undetectable server-side**. Nothing in ClickHouse can tell you it
  happened, and the resulting number looks perfectly reasonable.

So a single writer using the wrong accuracy permanently poisons every series it
touches, and every future merge spreads it further. Pin `0.01` as a constant in
one place in the engine, with a test on it — never assemble it per call site.

## Gauges and dispersion

`num_first` / `num_last` are `argMin` / `argMax` over the composite
`(event_ts, value)`, never over `event_ts` alone.

- **Write:** `argMinState(value, (event_ts, value))` /
  `argMaxState(value, (event_ts, value))`
- **Read:** `argMinMerge(num_first)` / `argMaxMerge(num_last)`

`event_ts` is whole seconds and the finest granularity preset is 5s, so several
observations sharing one timestamp is the normal case. A bare-timestamp
`argMax` resolves ties by arrival order *and changes the answer after a
background merge* — measured 10/30/10 before `OPTIMIZE FINAL` and 10/30/20
after, for the same three observations. The tuple is a total order on
observable rows (two rows agreeing on both fields are indistinguishable), so
the larger value wins a tie for `last` and the smaller for `first`, stably and
with no per-replica sequence number.

`num_var` stores **population** variance.

- **Write:** `varPopState(value)` — **never `varSampState`**
- **Read:** `varPopMerge(num_var)`, and `sqrt(varPopMerge(num_var))` for stddev

`varSamp` is undefined at *n* = 1 and returns `nan`, and single-observation
buckets are routine at 5s. The query service rejects non-finite values as
upstream corruption, so a `varSamp` column would turn an ordinary sparse series
into a 500. `varPop` returns `0`. Sample variance stays derivable as
`varPop * n/(n-1)` from `num_count` (verified exact).

All three read as garbage on a row no numeric metric wrote — `argMaxMerge` as
`0`, `varPopMerge` as `nan` — so they are meaningful only where
`countMerge(num_count) > 0`.

## Distinct counts

`str_uniq` stores a `uniqCombined` state at **precision 14** (0015; it was
`uniq` through 0014).

- **Write:** `uniqCombinedState(14)(value)`, or
  `uniqCombinedStateIf(14)('', 1 = 0)` for the empty numeric-lane state
- **Read:** `uniqCombinedMerge(14)(str_uniq)`

Precision 14 measures <=0.7% error across 10^3–10^6 distinct values and caps the
state at **12,499 bytes**; `uniq` was unbounded and reached ~249,708. Below
~3,000 distinct per series `uniq` was 2–3x smaller, so this is a deliberate
trade of bytes in the cheap regime for a bound in the expensive one.

**This precision needs no writer-discipline section, unlike the sketch
accuracy above.** It is server-enforced: merging a `uniqCombined(14)` state at
any other precision fails with `Code: 43 ILLEGAL_TYPE_OF_ARGUMENT`. There is no
silent-acceptance path, so a mismatch is a loud query failure rather than
permanent corruption.

## Sparse columns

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
    argMinMerge(num_first)                              AS first,
    argMaxMerge(num_last)                               AS last,
    varPopMerge(num_var)                                AS variance,
    sqrt(varPopMerge(num_var))                          AS stddev,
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
