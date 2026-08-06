# Hosted MCP control plane

## Shipped

BayouDB now exposes one OAuth-only, stateless Streamable HTTP MCP resource at
`POST /api/mcp`. Better Auth owns browser sessions and the OAuth 2.1 lifecycle;
BayouDB retains its existing principal/capability model and exact per-tool scope
gates. The registry contains the 25 Catalog Operator tools documented in
`docs/architecture/mcp.md`, with no delete, ingestion-key, AI, schema, resource,
or prompt surface.

Base and derived preview/review logic and retained-event catalog reads are shared
domain services rather than internal HTTP calls. Event results are explicitly
untrusted and every page, raw payload, query, and serialized result boundary is
bounded. Revision-bearing base/derived/descriptor/sampling writes reuse the
existing transactional concurrency contracts.

## Verification

- TypeScript and production Next.js build: green.
- ESLint: 0 errors (10 pre-existing warnings).
- Web unit suites: 568 main tests, 7 isolated auth tests, 11 isolated MCP tests, and 133 DOM tests green.
- Live integration: Postgres 17/17, recommendations 6/6, hosted MCP 3/3.
- Browser smoke: login, named-client consent with four displayed scopes,
  authorization-code redirect, connected-client listing, and disconnect/removal.

## Durable references

- `docs/architecture/mcp.md` — protocol, OAuth, tool, scope, and budget contract.
- `docs/architecture/control-plane.md` — Better Auth boundary and shared catalog
  mutation rules.
- `docs/testing.md` — isolated Bun module-test groups and live MCP flow.
- `apps/web/integration/mcp.live.ts` — bootstrap, browser-session, OAuth,
  discovery, tool read/write, scope challenge, legacy rejection, refresh, and
  revocation proof.
