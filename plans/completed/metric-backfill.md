# Metric creation backfill

## Goal and scope

Opt-in descriptor archives (1h/1d/7d) and creation-only historical replay through
the existing Rust extractor. Changes remain on `codex/metric-backfill`.

## Verified state

- Descriptor retention is persisted, published in snapshots, and exposed in UI/API/MCP.
- Acknowledged raw archives use ClickHouse storage schema v4 with expiration filtering.
- New metrics queue frozen jobs; bounded Rust workers claim once and reuse live extraction.
- UI exposes creation lookback and progress, including partial failure and no auto-retry.
- Postgres migration 0025, canonical ClickHouse schema, and migration 0021 are supplied.
- Durable behavior and limits: `docs/architecture/backfill.md`.

## Validation

Rust unit/snapshot tests, Clippy, web unit/UI suites, typecheck, and focused ESLint
passed. Real ClickHouse tests verified raw payloads, expiry, tenant isolation,
descriptor deduplication, and archive failure before metric writes. Full-stack
backfill acceptance passed, including concurrent claims and terminal failure state.

The focused v3-to-v4 storage upgrade test passed with existing metric values
preserved and repeat migration a no-op. All 943 web unit/UI tests passed.

## Delivery

Implementation complete on the feature branch; no main integration or PR requested.
Migrations were exercised in isolated test databases. Local configured destinations
need Postgres migration 0025 and `just storage-migrate` before use.
