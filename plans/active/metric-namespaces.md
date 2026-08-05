## Goal

Add a shared namespace hierarchy for base and derived metrics: a Postgres-owned `namespaces` catalog with one seeded `default` namespace, per-namespace case-insensitive uniqueness of base and derived metric names, explicit namespace scope in the Query API and in every Grafana target, and one namespace-scoped database-style browser at `/metrics` — with a selected-metric detail pane and graph preview — replacing the separate metric and derived management views.

## Current verified state

- `apps/web/lib/db/schema.ts` declares the `namespaces` table plus required `namespace_id` foreign keys on `metric_definitions` and `derived_metric_definitions` with `ON DELETE RESTRICT`, and the four partial unique indexes (`namespaces_live_name_key`, `namespaces_one_default_key`, `metric_definitions_namespace_live_name_key`, `derived_metric_definitions_namespace_live_name_key`).
- `migrations/postgres/0014_metric_namespaces.sql`, `migrations/postgres/meta/0014_snapshot.json`, and the `_journal.json` entry exist. The migration is verified against three scratch Postgres databases: a valid fixture — including a base and a derived definition sharing one normalized name — migrates with every row assigned to the single seeded `default` namespace; a fixture with two case/whitespace-colliding live base definitions and a fixture with two colliding live derived definitions each fail on the first preflight statement with message `metric namespace migration blocked by duplicate live names`, the kind/normalized-name/live-count `DETAIL`, and the hint `Rename or soft-delete duplicates, then rerun the migration`, leaving no `namespaces` table and no `namespace_id` columns behind.
- `/metrics` is verified as the single namespace-scoped browser: base and derived definitions share one deterministically ordered list, both kinds are visible by default, inclusive filters preserve at least one kind, and list-local creation actions remain available in every state.
- Derived detail inputs expose their source metric names and pinned versions before Edit, with dependency fallback metadata kept in the control-plane authoring view only.
- Grafana’s editor session owns a synchronous target shadow. The empty-namespace → default → populated-alternate round trip is verified through unit coverage and Grafana 12.4.6.
- `/namespaces` is the authenticated management route under the Shape rail group. It keeps the default-first namespace table, count columns, create/rename/delete dialogs, revision-conflict recovery, and capability-safe unavailable state; `/metrics` creates from a separated selector action and navigates to the newly created UUID scope. Focused component contracts and the rendered Phase 4 create-select-manage-delete journey pass.

## Remaining work

- [ ] `apps/web/lib/db/namespaces.ts` repository and the `/api/control/namespaces` routes (list, create, rename, delete) with revision checks and the shared constraint-to-409 translator.
- [ ] Shared catalog name/row lock helper covering namespace, base, and derived mutations.
- [ ] Per-namespace scoping of base and derived authoring, catalog reads, and guarded base moves.
- [ ] Same-namespace derived dependency invariant plus the `namespace_mismatch` `DerivedDependencyReason` across publish, review, probing, and resolution.
- [ ] Namespace-explicit Query API v1 request/response and the three `GET /api/query/v1/metadata` envelopes.
- [ ] Cutover of every caller, script, provisioning harness, and fixture to runtime namespace discovery.
- [ ] Other namespace-scoped caller cutovers not covered above.
- [ ] Verification suites: unit, route, integration/live, browser journey, Grafana contract and live, Rust regression.

## Decisions and constraints

- Namespace is a Postgres control-plane and authorization scope; it never reaches ClickHouse, descriptors, engine snapshots, `tenant_id`, RowBinary, or `label_hash`.
- `default` is the row marked `is_default`; never a hard-coded UUID.
- Namespace names are display names — every URL and wire contract carries the stable UUID, so renaming breaks no saved browser or Grafana state.
- Collision semantics are PostgreSQL `lower(btrim(name))` enforced by the partial unique indexes; no `citext` and no new dependency.
- Namespace deletion is a soft delete and requires zero live base and zero live derived definitions; historical soft-deleted definitions retain the foreign key.
- Base moves are guarded and non-cascading; a base pinned by any historical derived input cannot move and published derived metrics are namespace-immutable.
- A valid UUID paired with an object in another namespace returns 404, never 403 — existence is not revealed.
- Nothing is deployed: every checked-in caller and fixture is migrated, with no compatibility branch, dual parser, or namespace inference.
- No roles, grants, namespace bindings, or RBAC service are added; the stable namespace UUID plus the Postgres membership check are the future seam.
- Namespace management is a dedicated `/namespaces` route visible to every authenticated session. Metrics retains one scope selector; writers create from its separated final action, which selects the created empty scope while preserving the kind filter and clearing search/selection.

## Relevant files

- `apps/web/lib/db/schema.ts`
- `apps/web/lib/db/namespaces.ts`
- `apps/web/lib/db/definition-commands.ts`
- `apps/web/lib/db/derived.ts`
- `apps/web/lib/query/metadata.ts`
- `apps/web/lib/query/contract.ts`
- `apps/web/components/console/catalog-view.tsx`
- `apps/web/components/console/metric-browser.tsx`
- `apps/web/components/console/namespace-manager.tsx`
- `apps/web/app/(console)/namespaces/page.tsx`
- `apps/grafana-datasource/src/editors.ts`
- `migrations/postgres/0014_metric_namespaces.sql`

## Validation status

Focused web and Grafana unit/type checks, both control-plane browser journeys, and the real Grafana 12.4.6 namespace round trip are green. Migration behavior — valid upgrade and both duplicate-name preflight failures — remains proven against scratch Postgres databases.

## Blockers

None.
