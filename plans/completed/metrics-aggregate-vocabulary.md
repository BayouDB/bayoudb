# Plan — `first`, `last`, `variance`, `stddev`, and `str_uniq` → `uniqCombined(14)`

Two changes to the `metrics` aggregate vocabulary, deliberately bundled:

1. **Add** four Query API aggregation kinds — `first`, `last`, `variance`, `stddev` — backed by three new columns, plus one new column on the numeric ingest lane.
2. **Swap** `str_uniq` from `AggregateFunction(uniq, String)` to `AggregateFunction(uniqCombined(14), String)`, bounding the least bounded column in the table.

Rationale and the rejected alternatives lie in [the aggregate-vocabulary rationale](../../docs/architecture/storage.md#aggregate-vocabulary-candidates-beyond-v1); this file is the execution plan only.

Every SQL fragment below was applied and read back on ClickHouse **26.3.17.56** against a scratch database built from the real `0001`–`0005` files. Measurements quoted are from that server.

## Why these ship together

They are independent features that share the two expensive things.

**They share the truncate.** Adding `num_first`/`num_last`/`num_var` already forces a truncate of `metrics`: pre-migration rows carry empty new states, an empty `argMax` state reads as `0` — indistinguishable from a real zero — and an empty `varPop` state reads as **`nan`**, which reaches the query service's finite-number guard as an upstream-corruption 500. Raw observations were never stored, so backfill is impossible. The `str_uniq` swap needs exactly the same thing for exactly the same reason: `ALTER ... MODIFY COLUMN` from `uniq` to `uniqCombined(14)` is **refused** by the server (`Code: 70 CANNOT_CONVERT_TYPE` — verified, so there is no silent-reinterpretation hazard), which makes it a drop-and-add that discards history.

**They share the materialized-view window.** Both require recreating `mv_metrics_ingest`, and a materialized view cannot be altered in place — **`CREATE OR REPLACE MATERIALIZED VIEW ... TO` is a syntax error on this server** (verified: `Code: 62`, `Expected one of: TEMPORARY, TABLE, ...`). Drop-and-recreate is forced, and while the view is absent, writes into `metrics_ingest` are **silently discarded**: it is a `Null` table, so there is no view to receive them and no error to see.

Doing these separately means paying a truncate and a silent-write-loss window twice. Nothing is deployed (`AGENTS.md`), so this is the cheapest either change will ever be.

Either half can still be dropped from the batch — they touch disjoint columns and disjoint API kinds. If the `str_uniq` swap is cut, drop Phase 1's `0014`/`0015`, keep `str_uniq` as `uniqStateIf` in the recreated view, and skip Phase 5.

## What this buys

| API kind | Reads | Answers |
| --- | --- | --- |
| `last` | `argMaxMerge(num_last)` | The gauge read — queue depth, temperature, connection count. Currently inexpressible; `avg` over a bucket is a different claim and usually the wrong one. |
| `first` | `argMinMerge(num_first)` | Bucket-opening value; the other half of a gauge, and the denominator for hand-computed deltas. |
| `variance` | `varPopMerge(num_var)` | Population variance over the observations in the output bucket. |
| `stddev` | `sqrt(varPopMerge(num_var))` | Same, in the metric's own units. |
| `approx_distinct` | `uniqCombinedMerge(14)(str_uniq)` | Unchanged in meaning. The state behind it stops being unbounded. |

Three new columns, four new kinds: one variance state serves both dispersion readings.

## Settled design decisions

Each was measured, and each has a cheaper-looking alternative that is wrong.

**1. The ordering key is the composite `(event_ts, value)`, never `event_ts` alone.**
`extract_row` receives `event_unix_seconds: i64` — **whole seconds**. At the 5s `Spillway` preset a bucket spans five distinct second values, so several observations sharing one timestamp is the normal case, not an edge case. `argMax` tie resolution is arrival-order dependent *and changes after a background merge*: three observations sharing one second, differing only in arrival order across parts, read `10 / 30 / 10` before `OPTIMIZE FINAL` and `10 / 30 / 20` after. Ordering by the tuple returned `30` for every arrival order, stable across the merge. Two observations sharing both `event_ts` and `value` are indistinguishable, so the tuple is a *total* order on observable rows — no per-replica sequence number, and therefore no cross-replica coordination. State cost **22 bytes**, against 14 for the bare `DateTime`.

**2. Store `varPop`, not `varSamp`.**
`varSamp` is undefined at *n* = 1 and returns `nan`; `varPop` returns `0`. A single-observation bucket is routine at 5s granularity, and `executeMetricQueryUsing` rejects non-finite values as upstream corruption — so a `varSamp` column turns an ordinary sparse series into a 500. Sample variance stays derivable as `varPop · n/(n−1)` using the `num_count` already stored (verified exact).

**3. `event_ts` is `DateTime('UTC')`, whole seconds, matching the engine.**
Not `DateTime64(3)`. The engine has no sub-second timestamp today, and per `AGENTS.md` nothing is deployed, so a speculative precision reservation buys nothing that dropping and reapplying would not. Deliberately *unlike* the `tenant_id` reservation, which exists only because a sort-key prefix can never be prepended; a column type can be changed freely pre-production.

**4. `uniqCombined` precision is 14.**
`P` sets where the state stops growing: it runs an exact small set, then a hash set at 8 bytes per value, then a fixed HLL of `2^P · 6` bits. The crossover against `uniq` is around 3,000 distinct values per series — below it `uniq` is 2–3× smaller, above it `uniqCombined(14)` is capped at 12,499 bytes while `uniq` runs to ~249,708. `P = 12` caps lower (3,291 bytes) but its 2.1–2.7% error exceeds the ~1% accuracy posture `quantilesDD`'s 0.01 already set for this system; `P = 14` measured ≤0.7% error across 10³–10⁶ distinct, which is `uniq`'s own accuracy class. This is a genuine trade, not a free win: it gives up bytes in the cheap regime to bound the expensive one, which is the right side for a system that does not enforce cardinality.

**5. Precision needs no `QuantileAccuracy`-style guard.**
The sketch-accuracy trap does not repeat here. `uniqCombined`'s precision is **structural and server-enforced**: reading a `uniqCombined(14)` state with `uniqCombinedMerge(12)` or `(17)` fails with `Code: 43 ILLEGAL_TYPE_OF_ARGUMENT`. A writer cannot silently drift it the way `quantilesDDState(0.2, …)` silently poisons a sketch. Two places will name `14` — the migration and `sql.ts` — and a mismatch is a loud query failure, so a plain test asserting the two agree is sufficient. Do **not** build a newtype for it. (The diagnostic renders as "`uniqCombined` instead of `uniqCombined`" — the server omits the parameter — so it says the types differ without saying how.)

**6. Numeric lane only, for the new kinds.** `metrics_ingest_strings` gains nothing; only its view changes, and only to name the new `str_uniq` type.

**7. No API guard is needed to keep the numeric kinds off string metrics.** `executeMetricQueryUsing` already asserts `(valueType === "string") !== (kind === "approx_distinct")`, which rejects a string metric asking for any numeric kind. Verified that this matters: a string-metric row reads `argMaxMerge(num_last)` as `0` and `varPopMerge(num_var)` as **`nan`**. That existing check is load-bearing, not cosmetic — do not weaken it.

## Phase 1 — ClickHouse schema

Seven new files in `migrations/clickhouse/`, one statement each per that directory's README. **The whole chain was applied in order on a scratch database and every file succeeded.**

| File | Statement | Notes |
| --- | --- | --- |
| `0011_add_metrics_gauge_dispersion_columns.sql` | `ALTER TABLE metrics` + three `ADD COLUMN IF NOT EXISTS` | Metadata-only: **zero** rows in `system.mutations`. |
| `0012_add_metrics_ingest_event_ts.sql` | `ALTER TABLE metrics_ingest ADD COLUMN IF NOT EXISTS event_ts DateTime('UTC')` | |
| `0013_drop_mv_metrics_ingest.sql` | `DROP VIEW IF EXISTS mv_metrics_ingest` | Write-loss window opens. |
| `0014_drop_mv_metrics_ingest_strings.sql` | `DROP VIEW IF EXISTS mv_metrics_ingest_strings` | Both views write `str_uniq`, so both must go before the swap. |
| `0015_swap_str_uniq_to_uniq_combined.sql` | one `ALTER TABLE metrics DROP COLUMN str_uniq, ADD COLUMN str_uniq AggregateFunction(uniqCombined(14), String)` | Legal as a single statement — verified. **Triggers a mutation**, unlike `0011`. |
| `0016_recreate_mv_metrics_ingest.sql` | `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest TO metrics AS …` | Write-loss window closes. |
| `0017_recreate_mv_metrics_ingest_strings.sql` | `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_metrics_ingest_strings TO metrics (…) AS …` | Keep the explicit target-column list from `0005`. |

Column types for `0011`:

- `num_first AggregateFunction(argMin, Float64, Tuple(DateTime('UTC'), Float64))`
- `num_last  AggregateFunction(argMax, Float64, Tuple(DateTime('UTC'), Float64))`
- `num_var   AggregateFunction(varPop, Float64)`

Comment each the way `0001` comments its columns: on `num_first`/`num_last` that they are meaningful only where `countMerge(num_count) > 0`, on `num_var` why it is `varPop`, and on `str_uniq` what precision `14` costs and buys.

New expressions in `0016`: `argMinState(value, (event_ts, value))`, `argMaxState(value, (event_ts, value))`, `varPopState(value)`, and `uniqCombinedStateIf(14)('', 1 = 0)` in place of `uniqStateIf`. **`quantilesDDState(0.01, 0.5)(value)` must be carried across verbatim** — that literal is the one that matters, and `0016` becomes its new home. `0017` uses `uniqCombinedState(14)(value)`.

`bayou-testkit` discovers every `NNNN_*.sql` in filename order, so integration tests pick all seven up with no change.

### Operational order — truncate between `0014` and `0015`

`TRUNCATE TABLE metrics` is not a migration file; it is a deployment step, and its position matters. Run it **after `0014` and before `0015`**: `0015`'s `DROP COLUMN` mutates every part to remove the column data, so truncating first leaves that mutation nothing to rewrite. Truncating after `0015` works but pays a full-table rewrite for data about to be deleted.

Pause ingestion for the whole `0013`–`0017` span, not just around the truncate.

### Phase 1 verification (done — reproduce before moving on)

On a scratch database built from `0001`–`0005` then the seven files above, with the numeric series written as **three interleaved blocks** carrying ties on two separate seconds:

| series | n | `first` | `last` | `variance` | `approx_distinct` | `str_uniq` bytes |
| --- | --- | --- | --- | --- | --- | --- |
| numeric, 5 obs, interleaved, ties | 5 | 10 | 90 | 800 | — | 2 (empty) |
| numeric, 1 obs | 1 | 42 | 42 | **0** | — | 2 (empty) |
| string, 5,000 distinct | 0 | — | — | `nan` | 5,034 (exact 5,000; 0.68%) | **12,499** |
| string, 2 distinct | 0 | — | — | `nan` | **2** (exact) | **18** |

Ground truth for row 1 is `first` 10, `last` 90, population variance 800; identical before and after `OPTIMIZE TABLE metrics FINAL`. Row 2 confirms decision 2. Rows 3 and 4 confirm decision 4 in both regimes — capped at high cardinality, and 18 bytes in the common case. Rows 3 and 4 reading `variance` as `nan` confirm decision 7.

For comparison, the same 5,000-distinct series under the current `uniq` measures **20,003** bytes, and would keep growing; `uniqCombined(14)` is already at its ceiling.

## Phase 2 — Engine write path

The engine already computes the unrounded timestamp and throws it away: `extract_row` passes `event_unix_seconds` into `bucket_start(...)` and keeps only the rounded result. The change is to carry it. Nothing in this phase concerns `str_uniq`.

- **`crates/bayou-core/src/row.rs`** — add a private `event_ts: i64` to `MetricRow`, set through `MetricRow::new` (never assignable independently, same reasoning as `label_hash`), exposed by an accessor and by `MetricRowParts`. `extract_row` stops discarding its `event_unix_seconds` argument. Run `lsp references` on `MetricRow::new` and `MetricRow::into_parts` first and migrate every caller in the same pass — no defaulted overload.
- **`crates/bayou-clickhouse/src/writer.rs`** — add `event_ts` to `INSERT_COLUMNS` and to `NumericIngestRow` in the same position. `StringIngestRow` is unchanged. Update the column-order contract doc comment, which currently pins `metric_id, bucket_ts, granularity_s, label_hash, labels, value`; `RowBinary` is positional, so that comment is the contract.
- **`crates/bayou-clickhouse/src/encode.rs`** — extend `encode_row`'s size accounting by four bytes and teach the test-only `encode_row_bytes` to emit `DateTime` as little-endian `u32`, so the hand-encoder equivalence test still compares like for like.

`event_ts` carries no `num_` or `str_` prefix, so the existing assertion that `INSERT_COLUMNS` names no aggregate column still holds.

## Phase 3 — Repoint the migration-coupled guards

Moving `mv_metrics_ingest` from `0003` to `0016` leaves four references behind. Three keep **passing** while no longer guarding anything, which is the dangerous kind.

- `crates/bayou-clickhouse/src/accuracy.rs` — `the_shipped_migration_builds_states_at_the_pinned_accuracy()` `include_str!`s `0003`. That file still contains its old `quantilesDDState(0.01, 0.5)`, so the test goes green while the sketch accuracy of the **live** view is unguarded. Repoint to `0016`. Also fix the module doc, which names `0003` as where the `-State` combinators live.
- `crates/bayou-clickhouse/src/writer.rs` — `the_ingest_objects_named_here_are_the_ones_the_migrations_create()` asserts against `0003`; repoint to `0016`. Add `0011`–`0017` to the one-statement-per-file assertion list.
- `crates/bayou-clickhouse/src/writer.rs` — the `ViewMissing` error tells an operator to apply `0003_create_metrics_ingest_mv.sql`, and a test asserts that exact filename appears. Both become `0016`.

`MetricWriter`'s startup `QuantileAccuracy::verify_sql(&ddl)` reads the live view's DDL from the server, so it keeps covering the real object with no change. That is the guard that actually protects the sketch; the `include_str!` tests protect the file that ships.

There is no `include_str!` guard on `0004`/`0005` and no `STRING_INGEST_VIEW` constant, so the strings view needs no repointing.

## Phase 4 — Query API, numeric kinds

- **`apps/web/lib/query/contract.ts`** — add `first`, `last`, `variance`, `stddev` to the `Aggregation` union and to the `scalarKinds` array validation walks.
- **`apps/web/lib/query/sql.ts`** — four entries in the `functions` map: `argMinMerge(num_first)`, `argMaxMerge(num_last)`, `varPopMerge(num_var)`, `sqrt(varPopMerge(num_var))`. The map already holds whole expressions, so the `sqrt` wrapper needs no new machinery. Trusted rendered text, never user input.
- **`apps/web/lib/query/service.ts`** — no change to the value-type check (decision 7). Leave the new kinds out of the safe-integer list `count` and `approx_distinct` use; they are floats.
- **`docs/query-api.md`** — extend the aggregation-kinds paragraph. State that `variance`/`stddev` are **population** statistics over the observations in the output bucket, and that `first`/`last` order by `(event_ts, value)`, so the larger value wins a timestamp tie for `last` and the smaller for `first`.

## Phase 5 — Query API, `approx_distinct` read

One line of production code, and the fixture that shadows it.

- **`apps/web/lib/query/sql.ts`** — `approx_distinct` becomes `uniqCombinedMerge(14)(str_uniq)`. This is the second place naming precision `14`; add a test asserting it matches the migration rather than a newtype (decision 5).
- **`crates/bayou-clickhouse/tests/write_path.rs`** — the hand-built drift-guard fixture view at ~line 512 writes `uniqStateIf('', 1 = 0)`. It must become `uniqCombinedStateIf(14)(...)` or the insert fails on a column-type mismatch and the test reports that instead of the accuracy drift it exists to prove.
- `approx_distinct`'s wire contract, response shape, and name do not change. It was never advertised as exact — `docs/query-api.md` calls it approximate — so no client-visible contract moves. Note in the docs that the estimator changed and error is ≤~0.7%.

## Phase 6 — Clients

Numeric kinds only; `approx_distinct` already exists everywhere.

- **`apps/web/components/console/query-console.tsx`** — extend `numericAggregations`.
- **`apps/web/lib/ui/query-browser.ts`** — the `Aggregation["kind"]` cast sites follow the union automatically; confirm no exhaustive switch needs a new arm.
- **`apps/grafana-datasource/src/contract.ts`** — add the four to `SCALAR_KINDS`.
- **`apps/grafana-datasource/src/types.ts`** — extend `BayouAggregation`.
- **`apps/grafana-datasource/src/editors.ts`** — add to `NUMERIC_FUNCTIONS` as `last()`, `first()`, `stddev()`, `variance()`. `functionLabel` renders any scalar kind as `kind(keys)` already, so `last(region)` and the pinned frame `displayName` need no work. The existing test asserting the picker disables itself once the menu is exhausted lists six kinds; widen that fixture.

## Phase 7 — Tests

Extend, do not duplicate:

- `crates/bayou-clickhouse/tests/write_path.rs` — the merge-assertion query gains the three new reads plus one case proving interleaved blocks with a timestamp tie resolve deterministically. The two `uniqMerge(str_uniq)` assertions (~lines 83, 192) become `uniqCombinedMerge(14)(str_uniq)`; both assert small exact counts (`2`), which `uniqCombined` still returns exactly.
- `crates/bayou-engine/tests/ingest.rs` — same `uniqMerge` swap at ~line 193; assert a written row carries the unrounded `event_ts` while `bucket_ts` stays rounded.
- `crates/bayou-engine/tests/support/mod.rs` — `MergedMetric` and `assert_is`. While editing, correct the doc comment claiming `avg` is load-bearing because it cannot be derived: `avgMerge` is bit-identical to `sumMerge / countMerge` (verified over a merge of 977 states). It is a useful corruption canary, which is a different and honest reason to keep it.
- `apps/web/lib/query/{sql,contract,service}.test.ts` — one case per new kind, a rejection case for a string metric requesting `last`, and the precision-agreement test from Phase 5.
- `apps/web/integration/postgres.live.ts` — the `[["count",5],["min",10],["max",49.5],["sum",149.5],["avg",29.9]]` table gains `first`, `last`, `variance`, `stddev`, and a single-observation series asserting `variance === 0` rather than a non-finite failure.
- `apps/grafana-datasource/tests/{datasource,editors}.test.ts` — fan-out and label rendering for a new scalar kind.

The table-list assertions in `write_path.rs` (~line 897) and `bayou-testkit/tests/harness.rs` (~line 68) are unaffected: no table is added or removed.

## Out of scope

- **Counter semantics** — `rate`, `increase`, `delta`. `last − first` is **reset-blind** and must not be presented as `increase`. `deltaSumTimestamp` is unusable here (silently wrong when partial states interleave) and the 26.3 native time-series family is experimental *and* does not compose with partial-label rollup. Both are analysed in the architecture documentation; neither is unblocked by this plan.
- **`topK` for string metrics** — the other high-value candidate, and the one that adds a capability rather than bounding a hazard. It needs its own column and its own API kind shape ("top n", never a ranked tail). Deliberately not bundled: it would widen the API surface in the same pass that changes an estimator, and the two want separate review.
- **Reclaiming `num_avg`** — exactly redundant with `sumMerge / countMerge`, and `sumCount` fuses sum and count into one 9-byte state. Real, but a separate deliberate change, not a rider.

## Cost

Three new numeric columns at 22 + 22 + 24 ≈ **68 bytes** of state per series per bucket, against `num_quantiles` alone at 80.6.

`str_uniq` moves from 4 bytes per distinct value with a ~249,708-byte ceiling to 8 bytes per distinct value with a **12,499-byte** ceiling. Net effect depends on the metric: a string series with 50 distinct values grows 202 → 402 bytes; one with 10,000 shrinks 40,003 → 12,499; one with 10⁶ shrinks 249,708 → 12,499. Numeric metrics are unaffected either way — their `str_uniq` state stays empty at 2 bytes.
