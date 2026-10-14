# Array-source expressions — shipped

The array-field picker remains the default; **Use an expression** selects or transforms items with event-root Zen, e.g. `filter(results, #.won)`. Both author the canonical `{kind:"array",expression}` source. Per-item values/labels, typed decimals, event filters/timestamps, sibling-item failures and fixed fan-out/output limits retain their documented semantics.

Postgres migration 0026 converts stored static sources and pinned backfill snapshots, preserves the immutable-version guard and bumps snapshot readiness. The snapshot protocol is v6. Web, Rust and demo/MCP callers use the new contract with no legacy reader. Computed-item assistance uses authoritative sample output; stale results remain display-only.

Durable contracts: `docs/architecture/metrics.md`, `control-plane.md`, `DESIGN.md`.

Validation:
- 1,001 web unit/component tests; 36 demo tests.
- 372 Rust workspace tests/doctests; 59 stack-gated tests ignored.
- Real Postgres metadata suite (20 tests), migration conversion/immutability test and computed-source backfill/live ingestion test.
- TypeScript, strict Rust Clippy, formatting, Drizzle migration checks and diff checks passed. Changed-file ESLint has no errors; six pre-existing unused-variable warnings remain.
- Browser acceptance and the complete stack-gated integration matrix were not run for this change.

Apply migration 0026 and restart the engine when updating an existing local stack; it must use protocol v6.
