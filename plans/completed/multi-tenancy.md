# Better Auth multi-tenancy — complete

Better Auth organizations now scope browser sessions, role grants, query/producer
credentials, and MCP consent/token lineage. Postgres tenant catalogs use restricted
role RLS and composite ownership constraints. Snapshot v5 carries independent engine
schedules; storage schema v2 carries authenticated tenant IDs through metric and
sample writes, aggregation, and queries. Console organization, membership, and
query-key management are available; bootstrap creates one default organization.

Durable contract, migration requirements, and deferred SaaS operations:
[`docs/architecture/tenancy.md`](../../docs/architecture/tenancy.md).

Verified: 774 web node tests, 159 UI tests, 39 live web tests, tenancy and RBAC
Chromium journeys, all Rust workspace tests including database integration and
doctests, 22 demo tests, TypeScript, production build, and lint (no errors).
ClickHouse migration 0019 also passed a schema-v1 upgrade check preserving existing
metric/sample data and separating new tenant writes. Temporary test databases were
dropped; no deployed application was modified.
