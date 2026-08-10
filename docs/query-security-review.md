# Query API v1 security review

Reviewed against [the architecture query contract](architecture/storage.md#query-api-v1-contract) and `docs/query-api.md`.

## Principals and ordering

`POST /api/query/v1` and metadata authenticate before parsing request bodies or reading Postgres/ClickHouse. Browser callers require a valid Better Auth session resolved to a current Bayou `UserPrincipal` with a role grant containing `queries:read` for the requested namespace; machine callers use only revocable `byq_` credentials whose SHA-256 digest is configured server-side and whose service scope is deployment-wide. MCP OAuth bearer tokens, ingestion keys, and engine-sync keys are not accepted. Anonymous, revoked, disabled, stale-generation, or permission-denied callers receive the stable private/no-store error envelope and cannot reach metadata or ClickHouse.
Browser metadata and query results are filtered to the principal's authorized namespaces. An explicit namespace or definition outside that set returns 404 rather than confirming cross-scope existence; role grants are loaded fresh and a scoped permission is valid only when its same role grant authorizes the namespace.

## Query shapes and data boundaries

The review covers scan, partial-label projection, coarser bucket rollup, equals/not-equals/not-like filtering (including missing and empty labels), and multi-percentile reads, for current, explicit historical, and all-version selection. Definition/version UUIDs are resolved in Postgres before analytical access. User values remain typed ClickHouse parameters sent as multipart POST fields, never URL/access-log parameters; only validated enums, bounded integers, and trusted percentile syntax affect SQL structure. LIKE wildcards retain documented ClickHouse semantics and are values, never fragments.

Every request is constrained to 31 days, 64 versions, 8 percentiles, 1,000 series, 50,000 points, a 10-second ClickHouse execution timeout, 256 MiB server memory, and an 8 MiB response. Ranges are half-open UTC. Deterministic ordering prevents response instability from exposing implementation order.

## Disclosure and failures

Metadata exposes only authorized namespace and definition/version contract fields. Query responses expose aggregate rows, not samples, credentials, SQL, ClickHouse hosts, or provider details. Successes and errors use `private, no-store`. ClickHouse response bodies are bounded and discarded on failure; client errors are redacted to the application envelope. Redirects are disabled so credentials cannot be forwarded.

## Acceptance evidence

Acceptance coverage proves compatible and incompatible history, half-open and 31-day bounds, missing/empty/wildcard filters, UTF-8 and reordered grouping, exact 8 MiB serialization behavior, browser and machine principals, malformed authenticated requests, revocation, and forbidden-dependency ordering. Aggregate/query cases are live; the exact-byte serialization boundary uses an injected route result so it can deterministically hit the limit. Historical index materialization is reproduced from a pre-index part with before/after `EXPLAIN indexes = 1` pruning. The pinned Grafana 12.4.6 harness covers secure provisioning, **Save & test**, scalar and percentile panel frames, and post-revocation rejection.
