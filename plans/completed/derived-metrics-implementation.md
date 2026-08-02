# Derived metrics — implementation

## Shipped

Derived metrics ship end to end: immutable Postgres versions and dependency
status; one bounded per-input ClickHouse statement; the discriminated Query API
source; control-plane validation/preview/review; four-step console authoring;
and console/Grafana discovery and queries.

The final local verification was green: `just ci`, `just test-integration`,
`just test-grafana-live`, and Chromium phases 4–7 plus `derived-authoring`.

## Capacity decision

The closed 10,000-series shape-selection evidence chose per-input subqueries.
Derived statements ship with the 512-MiB, null-preserving, half-budget-spill
execution budget. The 1,000-series shipping-capacity harness is retained as an
optional operator diagnostic; representative-hardware benchmarking and an
advertised derived-specific operand/range bound are not release gates.

## Durable references

- `docs/architecture/derived-metrics.md` — execution, alignment, and capacity
  rationale.
- `docs/query-api.md` — published source/response contract.
- `docs/testing.md` — proof and optional capacity diagnostics.
- `apps/web/scripts/derived-query-proof.{ts,test.ts}` — retained unique
  selection/evidence coverage.

