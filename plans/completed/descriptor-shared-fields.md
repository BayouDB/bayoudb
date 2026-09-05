# Descriptor shared-field authoring — complete

Shipped 2026-09-05. Descriptor creation/editing now uses Define → Review, shared index paths and separate typed exact conditions, optional multi-example checks, and explicit acceptance or dismissal of sent events. Examples never infer fields, timestamps, selector order, or navigation. The saved descriptor carries into metric creation.

Retained sample discovery searches authorized live descriptor and unmatched scopes before bounded grouping and keyset pagination. Payload reads remain explicit and reauthorized. No schema, ingestion, stored-key encoding, or sample quota changes.

Durable rationale: `docs/architecture/control-plane.md`, `events.md`, and `DESIGN.md`. Validation coverage: `docs/testing.md`.

Verified: node suites (671 tests), UI suite (151 tests plus the added cancellation regression), 5 isolated ClickHouse discovery tests including 5,000 retained entries, 20 live Postgres/control-plane tests, Phase 5 browser authoring journey, typecheck, lint (existing warnings only), and production build with demo configuration. Running demo inspected through the browser.

The wider MCP live suite has one environment failure: its OAuth test hardcodes port 3000, already occupied on this machine. Its other four tests pass. The running service was left in place.
