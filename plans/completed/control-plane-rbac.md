# Control-plane RBAC checkpoint

## Goal
Replace fixed-admin-only browser authorization with Better Auth authentication plus Bayou user, role, and namespace authorization while preserving credential boundaries and the Postgres-only namespace model.

## Scope
This initiative updates the control-plane, storage, MCP, overview, Query API, and query-security contracts and implementation. It defines local users, the immutable Administrator system role, custom role permissions, all/selected namespace scope, same-role permission-plus-namespace checks, user reset/disabled state, and session-generation invalidation.

## Completed state
- Architecture and query contracts document provider-neutral Better Auth authentication, Bayou role authorization, namespace-filtered browser discovery, deployment-wide `byq_` machine access, and fresh OAuth subject/generation checks.
- Postgres migration `0019_control_plane_rbac.sql` adds users, roles, grants, namespace scope, lockout state, OAuth lineage, and session-generation invariants; bootstrap is idempotent and environment-managed.
- Local login, logout, password change/reset, disable/reactivate, stale-session invalidation, and per-email advisory lockout are implemented with Better Auth crypto and provider-neutral principal loading.
- Control routes, browser query/metadata routes, and MCP tools enforce current RBAC with explicit unauthorized resource access hidden as 404; global credentials remain outside human RBAC.
- Console roles/users/password flows and namespace-filtered navigation are implemented; browser acceptance covers first-login reset, scoped visibility, live grant changes, disablement, and reset invalidation.

## Validation status
- `bun test` focused auth and policy checks: passed.
- `bun run test:ui`: passed.
- `BAYOU_ACCEPTANCE_PHASE=rbac bun run test:browser`: passed.
- Standalone MCP route/auth unit checks and `bun test ./integration/mcp.live.ts`: passed.
- `bun run typecheck`: passed.
- `just ci`: passed.

## Relevant files
`apps/web/lib/auth/authorization.ts`, `apps/web/lib/auth/better-auth.ts`, `apps/web/lib/auth/login-throttle.ts`, `apps/web/lib/auth/request.ts`, `apps/web/lib/auth/session.ts`, `apps/web/lib/db/access-control.ts`, `apps/web/app/api/auth/`, `apps/web/app/api/control/`, `apps/web/app/api/query/`, `apps/web/app/api/mcp/`, `apps/web/components/console/`, `apps/web/integration/browser/phase8-rbac.pw.ts`, `apps/web/lib/db/schema.ts`, `migrations/postgres/0019_control_plane_rbac.sql`, and the updated architecture/query contracts.

## Blockers
None.
