# Ingest overview — completed

Removed the standalone console Query route, navigation, calls to action, and unused
builder state. Query API, Grafana links, metric previews, and equation authoring remain.

Storage schema v3 adds shared minute-level AggregatingMergeTree summaries with 30-day
retention. The engine publishes bounded best-effort pre-extraction/per-version counters;
incremental views summarize numeric and string observations and approximate series.
Overview and metric detail enforce tenant and namespace authorization and expose
unavailable storage explicitly. No existing data is backfilled or rewritten.

Durable contract: `docs/architecture/ingest-overview.md`.
Upgrade: stop ingestion and run `just storage-migrate` for an existing destination.

Validation: workspace Rust tests (369 passed), Clippy and formatting; web tests
(924 passed), typecheck and lint; live ClickHouse rollup and engine tests; browser
overview, unavailable state, namespace permissions, and metric/equation authoring;
full-stack tenant isolation; fresh/resumed v1 and v2 storage upgrades. Lint retains
existing repository warnings. No remaining work or blockers.
