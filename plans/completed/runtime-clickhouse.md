# Runtime ClickHouse configuration — complete

Administrators initialize or verify one deployment connection in Settings. Credentials are encrypted in Postgres; credential updates, web readers and engine writers resolve runtime configuration. Snapshot v4 distributes connection revisions alongside metadata, with engine readiness/recovery and pinned request/sample writers. Demo bootstrap seeds only an absent binding. Historical destructive ClickHouse migrations are no longer replayed.

Durable contract: [storage connections](../../docs/architecture/storage-connections.md). Organization isolation, multiple active stores, destination replacement and encryption-key rotation remain deferred.

Validated: Rust workspace unit tests and Clippy; web unit/UI tests, typecheck, lint (43 existing warnings), production build with required authentication environment; live Rust ClickHouse and web Postgres/sample/MCP suites on isolated ClickHouse 26.3.17.56/PostgreSQL 18; browser runtime setup/credential updates/concurrency and administrator-only access. Cloud engine equivalence is covered by schema fixtures; no live Cloud service was used.
