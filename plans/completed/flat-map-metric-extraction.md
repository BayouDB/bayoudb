# Flat-map metric extraction

## Goal
Allow one metric definition to emit zero or more rows from one declared event-root array while preserving scalar one-row-per-event extraction.

## Scope
- Required `rowSource` (`event` or one dotted static `array` path) and base label scope (`event` or `item`) across Postgres, TypeScript, MCP, snapshots, Rust, and authoring.
- Rust bounded fan-out (1,024 items/definition/event; 100,000 rows/request), per-item partial failure, shared event filter/timestamp, row attribution, diagnostics, telemetry, indexed benchmarks.
- Required snapshot schema v3 and indexed runtime schedules; query/derived labels and ClickHouse/label-hash contracts remain unchanged.
- Progressive wizard, payload-grounded array discovery, advisory readouts, authoritative multi-row preview, and browser/live proof.

## Current verified state
- Approved implementation plan read from `local://flat-map-metric-extraction-plan.md`.
- Feature branch `flat-map-metric-extraction` created from clean common base.
- Baseline `just ci` passed before feature edits.
- Architecture docs updated for row source, scoped labels, v3 snapshots, limits, partial failure, scalar recommendations, and indexed benchmarks.
- Persistence contract landed: required Postgres row-source columns/checks, migration 0018, all TypeScript/MCP/control/recommendation carriers, and scalar fixture cutover.
- Core row-source/scoped-label extraction landed with bounded array evaluation, per-item failures, shared event timestamp/filter/labels, context isolation, and focused tests.

## Remaining work
- None. The extraction initiative is verified and ready to archive.

## Constraints and decisions
- Array members are objects; no nested arrays, wildcard/index syntax, zipping, Cartesian products, or user-configurable limits.
- Filter, timestamp, and event labels are evaluated once against the original event; array values use `{event,item}` and item labels are source-relative.
- No serde/JSON round-trip for typed Zen values; preserve canonical label bytes/hash and ClickHouse storage/query contracts.
- No deployed consumers: clean cutover, no legacy aliases/fallbacks.

## Relevant files
- `apps/web/lib/db/definition-commands.ts`, `apps/web/lib/db/schema.ts`, `apps/web/lib/engine/snapshot-store.ts`
- `crates/bayou-core/src/definition.rs`, `crates/bayou-core/src/extraction_config.rs`
- `crates/bayou-engine/src/rule.rs`, `crates/bayou-engine/src/snapshot.rs`, `crates/bayou-engine/src/app.rs`
- `apps/web/lib/zen/preview.ts`, `apps/web/components/console/metric-wizard.tsx`

## Validation status
- Baseline `just ci` was green before feature edits.
- Persistence, live Rust/Postgres migration, core extraction, engine/runtime, authoring, preview, and browser acceptance suites are green.
- `bun run test:integration`: 20 Postgres, 6 recommendation, and 5 MCP live tests passed.
- `BAYOU_ACCEPTANCE_PHASE=4 bun run test:browser`: Phase 4 journey passed; unrelated phase tests were skipped by the selector.
- `just benchmark-gates`: green; AOT 41 ns/evaluation, 195x speedup, array extraction 658 ns/row, schedule extraction 2,396 ns/event.
- Final `just ci`: green (format, clippy, Rust/web tests, typecheck, lint, and Next build).

## Blockers
- None.
