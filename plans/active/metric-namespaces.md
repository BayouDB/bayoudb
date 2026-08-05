## Goal

Complete namespace-scoped catalog behavior without changing namespace storage, wire, or identity invariants.

## Current verified state

- Namespace schema/migration, management surface, `/metrics` catalog, derived dependency metadata, and Grafana namespace discovery are in place.
- Namespace remains Postgres-only; UUID is the URL/wire identity; `default` is identified by `is_default`; engine, ClickHouse, descriptors, and `label_hash` remain namespace-free.

## Remaining work

- Query consumer metadata discovery must follow the existing three-envelope route: load namespaces, resolve the default/first namespace, then load its scoped catalog.
- Query URL state must have one canonical parser/serializer for `namespace`, `kind`, and `selected`, including fallback/canonicalization semantics.
- Focused Query component/browser coverage must prove preselection, failure/retry, and canonical Back/Forward behavior.

## Constraints

- No compatibility parser, namespace inference, or route-envelope change.
- A UUID/object mismatch remains 404; cross-namespace derived sources remain invalid.

## Relevant files

- `apps/web/components/console/query-console.tsx`
- `apps/web/lib/ui/query-browser.ts`
- `apps/web/app/api/query/v1/metadata/route.ts`

## Validation status

Namespace migration, catalog/management journeys, and Grafana namespace round trip are previously verified. Query consumer discovery and canonical URL coverage remain open.

## Blockers

None.
