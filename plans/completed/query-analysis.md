# Query analysis and Grafana integration

Shipped string TopK/count and pinned trend, correlation, SLO, and Theta set
analysis through the Query API. Grafana provides Analysis controls, per-input
filters/offsets, shared grouping, variables, scalar/time-series frames, units,
approximation metadata, and backend alert evaluation through shared builders.

Storage schema v5 adds string states and a min-merged completeness marker.
Offline upgrades preserve old history and reject incomplete analytics instead of
returning partial counts. Ingestion must be stopped during migration.

Design: [Query analysis](../../docs/architecture/query-analysis.md).
Usage: [Query API](../../docs/query-api.md#analysis) and
[plugin README](../../apps/grafana-datasource/README.md#analysis-and-string-insights).

Verified: Rust engine/ClickHouse suites, web node/UI tests and production build,
web typecheck/lint (existing warnings only), Grafana TypeScript tests/build and Go
tests/vet, six live ClickHouse tests, authenticated API/alert parity, all five
storage migration cases, and real Grafana 12.4.6 browser acceptance. The migration
fixture uses two minutes of real demo replay to exercise all nine segments within
its timeout. Browser evidence: `target/benchmark-results/query-analysis/`.

Existing unrelated demo/runtime worktree changes were preserved. No deployment
or migration of the user's running local database was performed.
