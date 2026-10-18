# Runtime storage connections

Postgres owns ClickHouse connection identity and credentials. One deployment binding selects one connection; metric authors never choose storage. Organizations share the deployment-owned destination, with tenant isolation on all writes and reads. Namespaces remain authorization subdivisions within each organization. Multiple active destinations and history migration are deferred; see [Tenant isolation](tenancy.md).

Administrators configure storage in Settings or through the explicit seed-only bootstrap command. Web and engine start without ClickHouse settings. Metadata authoring remains available; authenticated analytical operations and ingestion return 503 while storage is unconfigured. Initialization verifies access and the schema, creates a missing database and compatible missing objects, then atomically saves the connection/default and advances the snapshot version. Setup is serialized across web replicas and can resume after partial DDL. It never truncates, drops, or repairs incompatible tables. The current schema baseline replaces the historical destructive bootstrap chain.

The destination (host, port, TLS, database) becomes immutable at successful initialization. Credential changes are revision-checked, validated before publication, and propagate without restart. Passwords use AES-256-GCM with a dedicated 32-byte deployment key, unique nonces and connection-ID associated data. Read APIs never return passwords. HTTP(S) endpoints have no embedded credentials, path, query or fragment; redirects are forbidden and TLS certificates are verified. Private endpoints are supported for trusted deployment administrators. Untrusted organization-controlled egress is outside this release.

All analytical services resolve a connection through the deployment storage scope instead of process-global environment variables. Snapshot schema v6 carries a required nullable storage connection with its identity, revision and schema version. This secret-bearing endpoint is service-authenticated, TLS-only outside loopback, no-store, and supports explicit ETag polling. Storage changes participate in the same repeatable-read snapshot and transactional version bump as definitions and keys.

The engine installs metadata/key changes even while ClickHouse is unavailable. Each new storage revision owns clients and a readiness state; writes require successful verification from the engine. Verification retries even on 304 polls. Authentication pins the complete runtime snapshot, and queued samples and overview counters retain the selected writer. Metadata-only changes reuse clients; all revisions share process write admission and bounded sample/counter queues. Control-plane outages retain the last known good snapshot. Liveness does not depend on storage.

Canonical schema assets are shared by provisioning and test tooling. Verification covers column types/order/defaults, keys, TTL/index definitions, materialized-view projections and quantile accuracy 0.01. Cloud's SharedMergeTree equivalents are accepted without weakening semantic checks. Label/hash encodings, aggregate semantics, batching, acknowledgement modes and query budgets are unchanged.

`BAYOU_STORAGE_ENCRYPTION_KEY` is a base64-encoded 32-byte key provisioned outside Postgres. Keep it with the deployment secrets and backups; losing it makes saved passwords unreadable. Bootstrap only seeds an absent binding and never overwrites console changes. This release does not implement encryption-key rotation or custom certificate management.

## Offline schema upgrades

`just storage-migrate` upgrades the saved destination with ingestion stopped. It
retains its endpoint, credentials, and connection identity, validates the resulting
schema, then advances the saved schema version, connection revision, and snapshot
version together. A current schema is a no-op. The demo invokes this after seed-only
bootstrap and before starting either application process. Schema-v1 retained samples
are copied into the tenant-scoped table under `default`; interrupted upgrades can
resume without discarding the source table or duplicating copied sample IDs.

Storage schema v3 adds the shared ingest overview tables and materialized views.
Upgrading v2 creates these objects without rewriting metrics or samples; counters
start at installation. Storage schema v4 adds `event_archive`; upgrading v3 creates the archive without
rewriting existing rows. The engine requires v5 and verifies archive and summary
read/write grants. Descriptor retention remains off until explicitly enabled.

Storage schema v5 adds string count, TopK, Theta, and completeness states to the
existing metrics table and replaces the string materialized view. Upgrading
preserves old aggregate-only history with completeness zero; it cannot invent
missing observations or set members. New string writes mark completeness one;
min-merging keeps mixed old/new buckets incomplete. The offline migration is
idempotent after partial column/view changes. See [query analysis](query-analysis.md).
