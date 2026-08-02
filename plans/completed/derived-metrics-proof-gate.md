# Derived metrics — §16 proof gate (completed 2026-08-02)

Closed the `specs/derived-metrics.md` §16 gate so the specification could move to **Accepted** and implementation planning could begin. Superseded by [`plans/active/derived-metrics-implementation.md`](../active/derived-metrics-implementation.md).

## Outcome

- **Execution shape selected: per-input subqueries** — one aggregate CTE per pinned input, merged to a scalar before joining; driver CTE is the final row set; nullable `LEFT JOIN` on bucket plus matched dimensions.
- **Shared scan eliminated.** 9.4× memory and 4.1× wall time at eight inputs over 24 hours; failed 7 of 9 cells at 10,000 series per source and 6 of 9 at 1,000. Structural: one shared `GROUP BY` across heterogeneous aggregations materialises the whole aggregate vocabulary per slot.
- **No fundamental capacity limit.** The worst cell needs 282.8 MiB against a 256-MiB application setting and 57.9 s of server CPU, which an 8-core host serialised into 14.0 s wall. Both addressable by configuration and hardware, not redesign.
- **Semantics proven** against ClickHouse `26.3.17.56`: every §§6.4–6.8 fixture passes, and both candidates returned byte-identical ordered results wherever both ran.

## Durable output

- [`docs/architecture/derived-metrics.md`](../../docs/architecture/derived-metrics.md) — driver-shaped model, dependency-status contract, response envelope, 27-file caller trace. Summarised into `storage.md`, `metrics.md`, `control-plane.md`.
- [`docs/benchmarks/derived-metrics-query-2026-08-02.md`](../../docs/benchmarks/derived-metrics-query-2026-08-02.md) — full evidence.
- `just benchmark-derived-query-capacity`, `apps/web/scripts/derived-query-proof.{ts,test.ts}`, `crates/bayou-bench/fixtures/derived-query-proof.json` — retained harnesses.

## Incidental fixes

- `crates/bayou-bench/benches/query_projection.rs` — the Map-vs-Hash loader had been broken since migration 0012 appended `event_ts` to `metrics_ingest`, misaligning a positional `INSERT ... SELECT`. Now uses explicit column lists.
- `apps/web/package.json` — `test:node` did not include `scripts/`, so tests there never ran in CI.

## Known gaps carried forward

- The TypeScript client-boundary harness never completed at 10,000 series (interrupted mid-seed); it confirms the Rust verdict at 1,500. Records carry `scale.isDecisionScale`.
- Cross-harness `resultHash` equality was not established — the two harnesses are independent fixture generators. Intra-harness candidate equality, which the shape comparison rests on, is verified in both.
