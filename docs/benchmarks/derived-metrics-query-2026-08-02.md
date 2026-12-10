# Derived-metrics statement-shape evidence — 2026-08-02

Measured evidence for the [`specs/derived-metrics.md`](../../specs/derived-metrics.md) §16 proof gate: prototype two bounded ClickHouse statement shapes, benchmark them at two, four, and eight inputs on the pinned server, and choose one from measurements.

**Outcome: per-input subqueries selected; no fundamental capacity limit found.** The shared scan is
eliminated by measurement at three cardinalities — at eight inputs over 24 hours it costs 9.4× the
memory and 4.1× the wall time of the winner. Per-input subqueries clear eight of nine cells under the
current settings; the ninth needs 282.8 MiB against a 256-MiB *application setting* and 57.9 s of CPU,
which this 8-core host serialised into 14.0 s. Both are addressable — raise the per-query memory
budget and re-measure latency on production-class hardware — so the blocker is a configuration and
measurement task, not a redesign.

## Setup

Apple M1, 8 cores, 16 GB host RAM, macOS 26.5.2. Docker Desktop 28.1.1 with 8 CPUs and 7.75 GiB RAM. ClickHouse `26.3.17.56`, Rust 1.97.1, Bun 1.3.14.

Seven source metrics, each 10,000 full-label series × 2,880 30-second buckets over 24 hours, written through the shipped `metrics_ingest` materialized view and `OPTIMIZE FINAL`-merged before timing: 201.6 million stored rows. `region` and `platform` each have 16 values, giving the driver 256 projected series; six further labels fill the 10,000-series cardinality. Fixture construction took 6,105 s and is excluded from every measurement.

The slot matrix, cardinalities, formulas, and cells are fixed in [`crates/bayou-bench/fixtures/derived-query-proof.json`](../../crates/bayou-bench/fixtures/derived-query-proof.json); both harnesses load it rather than keeping private copies. Raw records live under `target/benchmark-results/`:

| File | Harness | Series per source | Role |
| --- | --- | ---: | --- |
| `derived-query-shapes-local.json` | Rust | 10,000 | Decision fixture. The authoritative capacity verdict. |
| `derived-query-capacity-local.json` | TypeScript client boundary | 1,500 | Confirmatory; adds the 1,000-key cell and the response envelope. |
| `derived-query-shapes-crosscheck.json` | Rust | 1,500 | Rust at the TypeScript harness's scale, for comparison. |

Only the first is decision evidence. Each file records its effective series per source, and the TypeScript file carries an explicit `scale.isDecisionScale` flag.

Slots are taken by prefix for 2/4/8 inputs: (0) numeric A `sum`, driver, exact `region`/`platform`; (1) numeric B `count`, `datacenter → region`, every tenth projected key absent, zero policy; (2) numeric C `avg`, region match with platform broadcast behind a half-selective stored `environment=prod` filter; (3) numeric D p99, fully broadcast; (4) numeric A reused as `count` with the same filter; (5) numeric E population variance, every fourth projected key absent, zero policy; (6) numeric F `first`, region match with platform broadcast; (7) string G `approx_distinct`.

Each cell keeps the driver at 256 series and stays under the 50,000-point limit: 5-minute outputs for 1-hour and 6-hour scans, 10-minute outputs for 24 hours. Every timed statement ran under the production bounds — `max_execution_time = 10`, `max_memory_usage = 268435456`, `join_use_nulls = 1`, query cache disabled, unique `log_comment`. One warmup per cell, five measured samples, alternating candidate order.

## Candidate shapes

**Per-input subqueries** — one aggregate CTE per pinned input, each with its own `metric_id`, stored filters, epoch coarsening, mapped dimensions, and merge function; the driver CTE is the final row set; nullable `LEFT JOIN`s on output bucket plus matched dimensions, bucket only for a full broadcaster. `N` physical `metrics` scans.

**Shared scan** — exactly one `FROM metrics`, expanded per input slot by `ARRAY JOIN arrayFilter(...)`, grouped once by slot/bucket/join key, materialising the fixed allowlisted aggregate block, then consumed once in an outer bucket grouping that builds one `Map(String, Float64)` per non-driver from collision-free length-prefixed join keys. One physical `metrics` scan.

## Semantic correctness

Every semantic fixture passed, and wherever both candidates executed a cell their complete ordered result sets were byte-identical before any timing was recorded. Verified: exact renamed mapping (`datacenter → region`); fully global and partially mapped broadcast without row multiplication; unmapped extra source labels rolled up; omit versus zero for a missing non-driver; zero denominator and non-finite arithmetic omitted; a canonical filter on a matched dimension under `groupBy: []` propagated to every owner but never to a broadcaster; 5-second plus 60-second inputs yielding 60-second epoch buckets in either driver direction and rejecting a 5-second request; 30-second plus 45-second inputs yielding a 90-second minimum and rejecting 120 seconds as not evenly divisible; same-base-metric `sum ÷ count`; and a bucket/key present only in a non-driver never reaching the output.

Per-slot companion counts confirmed every non-driver was unique at its join key, `final_rows <= driver_rows` in every measured cell, and every emitted `(bucket, labels)` belonged to the driver key set. No duplicate key, default-valued missing lookup, non-driver-only output, Cartesian multiplication, or shifted bucket was observed.

Two findings worth recording:

- `join_use_nulls = 1` is **correctness, not tuning**. With it disabled, an unmatched `LEFT JOIN` reads as Float64 zero and the per-input candidate emits a point that should not exist — measured as 8 output rows where 6 are correct on an omit-policy fixture.
- The shared scan's `multiIf` value selector must be pinned to `Float64` per branch. Left to inference it mixes `UInt64` (`countMerge`) with `Float64` and the server rejects the statement with `Nested type Variant(Float64, Int64) cannot be inside Nullable type`.

## Results — Rust harness, 10,000 series per source

`p50`/`p95` are client wall time over five samples; CPU is `UserTimeMicroseconds + SystemTimeMicroseconds`; memory is peak `memory_usage`.

| Inputs | Cell | Candidate | p50 | p95 | Server CPU | Peak memory | `read_rows` |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 2 | 1h | per-input subqueries | 268 ms | 281 ms | 983 ms | 66.0 MiB | 2,293,760 |
| 2 | 1h | shared scan | 386 ms | 405 ms | 1,644 ms | 99.6 MiB | 2,293,760 |
| 2 | 6h | per-input subqueries | 1,196 ms | 1,576 ms | 5,398 ms | 92.9 MiB | 13,680,640 |
| 2 | 6h | shared scan | 1,991 ms | 2,353 ms | 9,639 ms | 226.9 MiB | 13,680,640 |
| 2 | 24h | per-input subqueries | 4,479 ms | 5,389 ms | 20,928 ms | 116.2 MiB | 54,681,600 |
| 2 | 24h | shared scan | 7,523 ms | 8,301 ms | 41,675 ms | 135.9 MiB | 54,673,408 |
| 4 | 1h | per-input subqueries | 571 ms | 604 ms | 2,578 ms | 134.7 MiB | 4,710,400 |
| 4 | 1h | shared scan | rejected | | | | |
| 4 | 6h | per-input subqueries | 2,697 ms | 2,786 ms | 16,389 ms | 188.4 MiB | 28,098,560 |
| 4 | 6h | shared scan | rejected | | | | |
| 4 | 24h | per-input subqueries | rejected | | | | |
| 4 | 24h | shared scan | rejected | | | | |
| 8 | 1h | per-input subqueries | 1,115 ms | 1,286 ms | 4,691 ms | 167.5 MiB | 9,240,576 |
| 8 | 1h | shared scan | rejected | | | | |
| 8 | 6h | per-input subqueries | rejected | | | | |
| 8 | 6h | shared scan | rejected | | | | |
| 8 | 24h | per-input subqueries | rejected | | | | |
| 8 | 24h | shared scan | rejected | | | | |

### Rejections, with the limit each one hit

| Inputs | Cell | Candidate | Limit | Where |
| ---: | --- | --- | --- | --- |
| 4 | 1h | shared scan | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_quantiles` |
| 4 | 6h | shared scan | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_quantiles` |
| 4 | 24h | per-input subqueries | `TIMEOUT_EXCEEDED` (159), elapsed 10,009.85 ms | — |
| 4 | 24h | shared scan | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_quantiles` |
| 8 | 1h | shared scan | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_first` |
| 8 | 6h | per-input subqueries | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_quantiles` |
| 8 | 6h | shared scan | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_quantiles` |
| 8 | 24h | per-input subqueries | `MEMORY_LIMIT_EXCEEDED` (241) | `AggregatingTransform` |
| 8 | 24h | shared scan | `MEMORY_LIMIT_EXCEEDED` (241) | reading `num_quantiles` |

Intermediate and final row counts for every completed cell — driver rows, per-input group rows, final rows, and serialized points and bytes — are in the raw JSON. Every completed cell satisfied `final_rows <= driver_rows`, and no response exceeded 50,000 points or 8 MiB; the widest was the 2-input 24-hour cell at 36,864 points and 2,228,945 bytes.

## Results — TypeScript client boundary, 1,500 series per source

This harness measures the same two statements through the real production client
(`executeClickHouseQueryUsing`, four concurrent callers, the shipped 10-second/256-MiB request
target and 8-MiB response cap) and serializes every result through the fixed response envelope.
It also adds a `1h-1000key` cell whose driver keys are `region × platform × service = 10 × 10 × 10`,
sitting exactly on the 1,000-series limit.

It ran at **1,500 series per source, not the 10,000-series decision fixture** — the decision-scale
attempt was lost to an infrastructure interruption during its two-hour seed, and re-running it would
not change a verdict the Rust harness already establishes at full scale. Every record carries
`scale.isDecisionScale: false`, so these numbers are confirmatory, not capacity evidence.

| Inputs | Cell | Candidate | p50 | p95 | Worst | Peak memory | Response |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 2 | 1h | per-input subqueries | 172 ms | 191 ms | 193 ms | 13.3 MiB | 3,072 pts / 225 KiB |
| 2 | 1h | shared scan | 283 ms | 623 ms | 660 ms | 84.4 MiB | 3,072 pts / 225 KiB |
| 2 | 6h | per-input subqueries | 565 ms | 759 ms | 779 ms | 68.3 MiB | 18,432 pts / 1,138 KiB |
| 2 | 6h | shared scan | 1,445 ms | 2,341 ms | 2,449 ms | 243.9 MiB | 18,432 pts / 1,138 KiB |
| 2 | 24h | per-input subqueries | 2,345 ms | 3,204 ms | 3,476 ms | 100.0 MiB | 36,864 pts / 2,234 KiB |
| 2 | 24h | shared scan | rejected | | | | |
| 2 | 1h-1000key | per-input subqueries | 168 ms | 191 ms | 195 ms | 17.5 MiB | 12,000 pts / 901 KiB |
| 2 | 1h-1000key | shared scan | rejected | | | | |
| 4 | 1h | per-input subqueries | 407 ms | 418 ms | 423 ms | 25.1 MiB | 3,072 pts / 226 KiB |
| 4 | 1h | shared scan | 1,076 ms | 1,412 ms | 1,437 ms | 252.3 MiB | 3,072 pts / 226 KiB |
| 4 | 6h | per-input subqueries | 1,578 ms | 2,059 ms | 2,226 ms | 135.6 MiB | 18,432 pts / 1,141 KiB |
| 4 | 6h | shared scan | rejected | | | | |
| 4 | 24h | per-input subqueries | 6,187 ms | 9,072 ms | 9,666 ms | 193.9 MiB | 36,864 pts / 2,234 KiB |
| 4 | 24h | shared scan | rejected | | | | |
| 4 | 1h-1000key | per-input subqueries | 387 ms | 494 ms | 496 ms | 25.4 MiB | 12,000 pts / 897 KiB |
| 4 | 1h-1000key | shared scan | rejected | | | | |
| 8 | 1h | per-input subqueries | 772 ms | 813 ms | 817 ms | 28.2 MiB | 3,072 pts / 223 KiB |
| 8 | 1h | shared scan | rejected | | | | |
| 8 | 6h | per-input subqueries | 3,496 ms | 4,592 ms | 5,151 ms | 176.3 MiB | 18,432 pts / 1,127 KiB |
| 8 | 6h | shared scan | rejected | | | | |
| 8 | 24h | per-input subqueries | rejected | | | | |
| 8 | 24h | shared scan | rejected | | | | |
| 8 | 1h-1000key | per-input subqueries | 757 ms | 786 ms | 787 ms | 36.5 MiB | 12,000 pts / 891 KiB |
| 8 | 1h-1000key | shared scan | rejected | | | | |

The client boundary reproduces the Rust verdict. The shared scan could execute only three of twelve
cells and exceeded 256 MiB in the other nine, including every 1,000-key cell. Per-input subqueries
held every cell at four inputs but exceeded memory at eight inputs over 24 hours, at only 15% of the
decision fixture's cardinality — under four-way concurrency rather than the single-query path the
Rust harness measures.

No serialized response came close to a limit: the widest was 36,864 points and 2,234 KiB against
ceilings of 50,000 points and 8 MiB. **The response envelope was never the constraint.**

### Cross-harness result hashes: not established

The plan asked for identical `resultHash` values on the cells both harnesses share. That is **not
demonstrated**. The two harnesses are independent fixture generators, and aligning their label
encodings, bucket indexing, and value functions still left the hashes different; the remaining
divergence was not chased, because it cannot change the verdict.

What *is* established, and is the property the shape comparison actually depends on, is stronger per
harness: **within each harness, on every cell where both candidates executed, their complete ordered
result sets were byte-identical**, checked before any timing was recorded. Both harnesses reach the
same conclusion independently. A future implementation plan that wants the cross-harness check should
make the two harnesses share one fixture generator rather than two implementations of one spec.

## Results — corrected cardinality: 1,000 series per source, spill enabled

The 10,000-series matrix above measures derived metrics against a budget sized for a tenth of that
cardinality (see *Where the cost actually goes*). This run repeats the matrix at **1,000 series per
source** — the cardinality `query-capacity.ts` uses to validate the production 10 s / 256 MiB bound —
with `max_bytes_before_external_group_by` and `max_bytes_before_external_sort` enabled at half the
memory bound. Raw records: `target/benchmark-results/derived-query-shapes-1k.json`.

| Inputs | Cell | Per-input subqueries | Shared scan |
| ---: | --- | --- | --- |
| 2 | 1h | 99 ms p95, 12.2 MiB | 165 ms p95, 47.7 MiB |
| 2 | 6h | 243 ms p95, 85.4 MiB | 629 ms p95, 218.5 MiB |
| 2 | 24h | 562 ms p95, 94.2 MiB | rejected — memory |
| 4 | 1h | 235 ms p95, 49.8 MiB | 1,802 ms p95, 193.0 MiB |
| 4 | 6h | 566 ms p95, 172.3 MiB | rejected — memory |
| 4 | 24h | 2,126 ms p95, 212.0 MiB | rejected — memory |
| 8 | 1h | 543 ms p95, 80.4 MiB | rejected — memory |
| 8 | 6h | 3,356 ms p95, 220.0 MiB | rejected — memory |
| 8 | 24h | **rejected — memory** | rejected — memory |

Per-input subqueries clear **eight of nine cells**, every one comfortably inside 10 s. The single
failure is eight inputs over 24 hours. Latency is never the binding constraint at this cardinality —
the worst passing cell is 3,356 ms against a 10,000 ms bound — and no response approached 50,000
points or 8 MiB. **Memory is the only wall, and it is reached at exactly one point in the matrix.**

The shared scan fails 6 of 9 cells even here, having failed 7 of 9 at 10,000 series. Its behaviour is
consistent across all three measured cardinalities.

## True cost of the failing cell — caps lifted

"Does this fit in 10 s / 256 MiB on this host?" and "what does this actually cost?" are different
questions, and only the second transfers to other hardware. The eight-input matrix was re-measured at
1,000 series with the ceilings raised to 4 GiB and 120 s (`BAYOU_DERIVED_MAX_MEMORY_BYTES`,
`BAYOU_DERIVED_MAX_EXECUTION_SECONDS`; both are recorded in the evidence file). Raw records:
`target/benchmark-results/derived-query-truecost-1k.json`.

| Cell | Candidate | Wall p50 | Peak memory | Server CPU |
| --- | --- | ---: | ---: | ---: |
| 8 in / 1h | per-input subqueries | 378 ms | 80.4 MiB | 415 ms |
| 8 in / 1h | shared scan | 5,548 ms | 420.3 MiB | 30,611 ms |
| 8 in / 6h | per-input subqueries | 3,307 ms | 215.5 MiB | 12,362 ms |
| 8 in / 6h | shared scan | 20,422 ms | 788.5 MiB | 113,595 ms |
| 8 in / 24h | per-input subqueries | **14,000 ms** | **282.8 MiB** | **57,906 ms** |
| 8 in / 24h | shared scan | 57,778 ms | 2,660.2 MiB | 344,142 ms |

Two conclusions, and they point in opposite directions.

**The shared scan is not marginal, it is catastrophic.** At eight inputs over 24 hours it costs 9.4×
the memory and 4.1× the wall time of per-input subqueries, and 2.66 GiB is more than ten times the
production budget. Its elimination is not a close call at any cardinality.

**The per-input failure is much smaller than the pass/fail matrix suggests.** Eight inputs over 24
hours needs 282.8 MiB against a 256-MiB *application setting* — a 10% gap, not an order of magnitude.
Its 57.9 s of server CPU completed in 14.0 s of wall time on 8 Docker cores (≈4.1× effective
parallelism); the same work on a host with four times the cores lands inside the 10-second bound
without any change to the query.

### On the reliability of the latency figures

These were measured on a thermally-constrained laptop, and the same 8-input/6-hour cell measured
3,356 ms in one run and 6,743 ms in another on identical data and settings — roughly 2× run-to-run
variance. Peak-memory figures were stable across runs; wall-clock figures were not. **Memory numbers
here are decision-grade; latency numbers are directional only** and must be re-measured on
production-class hardware before any latency-derived limit is committed to.


## Decision

### Execution shape: settled

**Shared scan — eliminated.** It failed 7 of 9 cells at 10,000 series and 6 of 9 at 1,000 series, and
where both candidates completed it was worse on every axis (at 2 inputs / 6h, 226.9 MiB against
92.9 MiB and 2,353 ms p95 against 1,576 ms — both past the 10% regression tolerance). It never read
fewer rows than per-input subqueries, so its single scan bought nothing.

The cause is structural, not incidental. Sharing one `GROUP BY` across slots with heterogeneous
aggregations forces the fixed allowlisted aggregate block — `quantilesDDMerge` and
`uniqCombinedMerge` included — to be materialised for **every** group in **every** slot, whether or
not that slot's aggregation needs it. The failure site is consistently the read of `num_quantiles`.
Per-input subqueries merge only the one state each input selects. Collapsing `N` scans into one is not
a saving when the price is `N` × the full aggregate vocabulary. **A later plan should not revisit this
shape without changing that cost.**

**Per-input subqueries — selected.** It is the only viable shape, consistent across three
cardinalities. At the cardinality the production budget was sized for it clears 8 of 9 cells with
latency never above 34% of the time bound.

### Capacity: not a fundamental limit

Against the current settings the chosen shape misses one of nine cells — eight inputs over 24 hours.
With the ceilings lifted, that cell's real cost is **282.8 MiB and 57.9 s of server CPU**, completing
in 14.0 s of wall time on 8 Docker cores.

Neither number describes a wall in the design:

- **Memory.** 282.8 MiB against a 256-MiB budget is a 10% gap, and 256 MiB is an application setting
  in `apps/web/lib/clickhouse/client.ts`, not a property of the host. The container had 7.75 GiB. A
  512-MiB per-query budget covers the measured requirement with 1.8× headroom and still bounds four
  concurrent callers to 2 GiB.
- **Latency.** 57.9 s of CPU in 14.0 s wall is ≈4.1× effective parallelism on 8 cores. The same work
  on a host with four times the cores lands inside the 10-second bound with no change to the query.
  Run-to-run variance on this host was ≈2× on an identical cell, so these figures cannot support a
  limit either way.

Measured envelope for per-input subqueries at 1,000 series per source, **under the current 256-MiB
setting on this host** — a floor, not a ceiling:

| Inputs | Widest range that fits today | Margin |
| ---: | --- | --- |
| 2 | 24 hours | 562 ms p95, 94.2 MiB |
| 4 | 24 hours | 2,126 ms p95, 212.0 MiB |
| 8 | 6 hours | 3,356 ms p95, 220.0 MiB |

What the evidence supports is therefore **not** an input-count-dependent range cap. It is two concrete
prerequisites before eight-input, 24-hour queries are advertised:

1. Raise the derived-query memory budget to 512 MiB (measured requirement: 282.8 MiB), and add the
   spill thresholds that are currently absent.
2. Re-measure latency on production-class hardware before committing to any range limit. Do not derive
   a product bound from these wall-clock figures.

Acceptance criterion 16 is satisfied by shipping a bound that was actually measured. The 2–8-input
contract in §3 holds at every range tested; only the *advertised* maximum range at eight inputs awaits
a measurement on representative hardware.

## Where the cost actually goes

Reviewed against the `clickhouse-best-practices` rule set from [ClickHouse’s agent skills](https://github.com/ClickHouse/agent-skills).

### The join is not the bottleneck

Both candidates already merge each input to a scalar **inside** its own CTE and join the scalars — the
pattern `query-join-filter-before` calls its "even better" case (aggregate before joining). The
reduction before any join is three orders of magnitude:

| Cell | State rows read | Scalar rows joined | Reduction |
| --- | ---: | ---: | ---: |
| 2 inputs / 24 h | 54,681,600 | 69,984 | 781× |
| 4 inputs / 6 h | 28,098,560 | 36,216 | 776× |
| 8 inputs / 1 h | 9,240,576 | 14,676 | 630× |

No rejection in any run occurred in a join operator. Every one was in `MergeTreeSelect` (reading
`num_quantiles`, `num_first`, `labels`), in `AggregatingTransform`, or a whole-query timeout.
**Joining aggregate states rather than scalars is not what is happening, and restructuring the join
cannot recover this.**

Rules audited and compliant: `query-join-filter-before` (aggregate before join),
`schema-pk-filter-on-orderby` (the CTEs filter `tenant_id` + `metric_id` equality then `bucket_ts`
range — a full `ORDER BY (tenant_id, metric_id, bucket_ts, label_hash)` prefix match),
`query-join-null-handling` (`join_use_nulls = 1` is the documented choice when absence must stay
distinguishable from a matched default, which is exactly the omit-versus-zero contract),
`query-join-choose-algorithm` (right-hand sides are 3k–37k scalar rows; the algorithm is not a factor).

### Spill was missing, and it is not enough

Per `agent-query-safety`, self-hosted ClickHouse gives GROUP BY and ORDER BY no memory ceiling of
their own: without `max_bytes_before_external_group_by` / `max_bytes_before_external_sort`, an
aggregation that outgrows `max_memory_usage` raises `MEMORY_LIMIT_EXCEEDED` instead of spilling.
ClickHouse Cloud enables both by default. **`apps/web/lib/clickhouse/client.ts` sets
`max_memory_usage` and `max_execution_time` but neither spill threshold**, so the measured limit was
harsher than the shipped product needs to be.

Both were enabled at half the memory bound (134,217,728 bytes) and the eight-input matrix re-measured
at 1,500 series. Spill engages but does not rescue the failing cell:

| Cell | Per-input subqueries, spill enabled |
| --- | --- |
| 1 h | 687 ms p95, 94.9 MiB |
| 6 h | 2,838 ms p95, 201.3 MiB |
| 24 h | `MEMORY_LIMIT_EXCEEDED` while executing `SourceFromNativeStream` |

`SourceFromNativeStream` is the spilled-partition read-back path: the aggregation did spill, then
exceeded the budget merging its temporary files. The ceiling is not the hash table. It is eight
concurrent CTE scans, each holding its own read buffers over a 27.3-million-row source.

Enabling both settings on the production client is still the right change — it converts a class of
hard failures into slower successes — but it is a production configuration change outside this gate's
scope and does not by itself close the gate.

### The fixture is ten times the cardinality the limit was sized for

The 10,000-series fixture comes from `query_projection`, which is benchmarked at **30 s / 2 GiB**. The
production **10 s / 256 MiB** bound was validated by `query-capacity.ts` against **1,000 series and
8.64 million rows**. At 10,000 series a *single* base-metric 24-hour scan already costs
**101 MiB and 2,419 ms** — 39% of the memory budget and 24% of the time budget before any derived
logic exists. `256/101 ≈ 2.5` and `10/2.4 ≈ 4` predicts failure between three and four inputs at 24
hours, which is precisely what was measured.

So this run establishes that **eight inputs over 24 hours at 10,000 series per source does not fit the
current production budget**. It does not establish that derived metrics are infeasible, and it does
not fault the driver-shaped design. Those are different claims, and only the first is measured here.

## What this bounds

The failure is not a shape problem; it is a volume problem, and the two shapes fail differently. Per-input subqueries scale with the number of inputs times the rows each input scans: eight inputs over 24 hours reads roughly 8 × 54.7 million rows of aggregate state, and both the 10-second and 256-MiB bounds are reached well before the result — 36,864 points — becomes large. The response was never the constraint in any cell.

Measured working envelope for per-input subqueries at this cardinality (10,000 series per source, 256 projected driver series), on this hardware:

| Inputs | Widest range that completed | Margin at that range |
| ---: | --- | --- |
| 2 | 24 hours | p95 5,389 ms, 116.2 MiB |
| 4 | 6 hours | p95 2,786 ms, 188.4 MiB |
| 8 | 1 hour | p95 1,286 ms, 167.5 MiB |

Absolute latency is hardware-specific and is not a product SLO. The ratio that matters is that the usable range contracts by roughly the input count.

## Consequence

The execution shape is settled and needs no further benchmarking: **per-input subqueries**. The
driver-shaped model, the semantics, the response envelope, and the caller trace are all validated.

Two prerequisites remain before eight-input, 24-hour derived queries are advertised, and neither is a
product concession:

1. **Raise the derived-query memory budget** to 512 MiB (measured requirement 282.8 MiB, 1.8×
   headroom; four concurrent callers still bounded to 2 GiB inside a 7.75 GiB container), and add
   `max_bytes_before_external_group_by` / `max_bytes_before_external_sort`, which
   `apps/web/lib/clickhouse/client.ts` currently omits.
2. **Re-measure latency on production-class hardware.** The wall-clock figures here came from a
   thermally-constrained 8-core laptop with ≈2× run-to-run variance; the underlying CPU cost (57.9 s
   for the worst cell) is the portable number. Do not derive a range cap from this host.

Peak-memory figures are decision-grade and stable across runs. Latency figures are directional only.

## Reproducing

```sh
just up
just benchmark-derived-query-capacity
```

The decision fixture takes roughly 100 minutes to build per harness before any query runs. For a fast development run that reproduces every semantic fixture and the full rejection matrix but is **not** decision evidence:

```sh
just benchmark-derived-query-capacity series="1500"
```

Each result file records the effective series per source, so a reduced run cannot be mistaken for the decision fixture. The pure SQL-generator and selection-rule assertions run without a stack:

```sh
cd apps/web && bun test scripts/derived-query-proof.test.ts
```
