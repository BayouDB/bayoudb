## Target

- Demo MCP bootstrap: `just demo`, `.env.example`, `scripts/demo.mjs`, Better Auth OAuth discovery, and the MCP transport.

## Dependents (4)

- `justfile`: writes/loads the demo origin, derives the Next.js port, and starts the control plane.
- `scripts/demo.mjs`: retains or migrates generated demo environment values.
- `apps/web/lib/auth/better-auth.ts`: advertises OAuth authorization-server metadata and accepts or rejects client registration.
- `apps/web/app/api/mcp/route.ts`: selects stateless legacy handling only in demo mode.
- `README.md`: documents the out-of-box demo endpoint.

## Affected Stories

- No release plan or epic capsule covers the demo MCP bootstrap contract.

## Test Coverage

- `scripts/demo.test.mjs`: verifies demo environment migration and explicit configuration preservation.
- `apps/web/integration/mcp.live.ts`: exercises authorization, consent, token issuance, discovery, Dynamic Client Registration, the demo metadata workaround, and production registration rejection.
- `apps/web/integration/mcp-route.unit.ts`: verifies Codex's 2025 protocol initializes through the demo transport while deployments reject it.
- Gap closed: demo discovery omits only Codex's issuer-requirement metadata flag, authorization callbacks retain `iss`, and the demo accepts Codex's stateless legacy protocol.

## Risk: Medium

The OAuth provider and MCP transport are shared security boundaries. The change preserves production registration rejection, RFC 9207 metadata, and 2026-only transport while enabling only the local demo's public-client registration and scoped workarounds for Codex's known callback and protocol limitations.

## Recommended action

Proceed with the demo-only 3100 origin, Dynamic Client Registration, Codex metadata workaround, and stateless 2025 transport; retain RFC 9207 `iss` in callbacks and remove Codex compatibility behavior when the client adopts the modern protocol.
