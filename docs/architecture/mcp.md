# Hosted MCP control plane

## Boundary and protocol

BayouDB exposes one hosted Model Context Protocol resource for catalog operators:

- Canonical deployment origin: required `BAYOU_PUBLIC_URL`.
- OAuth issuer and authorization server: `${BAYOU_PUBLIC_URL}/api/auth`.
- MCP protected resource: `${BAYOU_PUBLIC_URL}/api/mcp`.
- JSON Web Key Set: `${BAYOU_PUBLIC_URL}/api/auth/jwks`.
- Transport: stateless Streamable HTTP at `POST /api/mcp`.
- Protocol version: deployments accept `2026-07-28` only. Exact `BAYOU_DEMO_MODE=1`
  additionally serves the stateless `2025-06-18` compatibility transport required by
  Codex CLI 0.146.1 over the same trusted-LAN demo origin.

Production origins must use HTTPS. Plain HTTP is permitted for loopback development and for the one canonical non-loopback trusted-LAN origin advertised by exact demo mode. Deployments reject legacy MCP initialization, the 2025 protocol fallback, stateful sessions, GET/SSE, and DELETE. Every mode retains exact advertised `Host`/`Origin`, issuer, resource, JWKS, redirect, consent, and bearer validation.
The pinned `@better-auth/mcp` and `@better-auth/oauth-provider` patches expose an opt-in `allowInsecureHttp` transport exception because the upstream packages otherwise reject a non-loopback HTTP resource and rewrite its issuer to HTTPS before application policy runs. BayouDB passes that option only under exact demo mode; both dependencies' default HTTPS/loopback validation remains unchanged.

The MCP endpoint is the only BayouDB route that accepts OAuth bearer access tokens. Browser cookies and MCP bearer tokens are deliberately non-interchangeable. The REST Query API accepts an authorized Better Auth browser session or a dedicated `byq_` machine key; it never accepts MCP OAuth tokens. Conversely, `/api/mcp` never accepts browser cookies, `byq_` keys, query-string tokens, or body tokens.

## Identity and authorization

Better Auth is the authentication and session provider. It owns browser sessions, OAuth authorization state, client metadata, grants, authorization codes, access and refresh tokens, and signing keys; it does not own Bayou roles or application permissions. A local credential establishes an internal Bayou `user.id`, and each request resolves current authorization from that user rather than from cached session roles or OAuth claims.

The environment-managed `deployment-admin` remains the bootstrap/emergency administrator and source of `BAYOU_ADMIN_PASSWORD`, but it is not the only browser principal. Managed local users may be assigned the immutable `Administrator` system role, which grants every current and future permission, or custom role grants with organization-wide and namespace-scoped permissions. Disabled users cannot authenticate; reset-required users are limited to logout and their own password-change route; a changed user generation invalidates older browser and OAuth sessions.

Direct Better Auth signup/sign-in, organization mutation, profile mutation, and email-reset endpoints remain blocked. Bayou owns signup and invitation acceptance (see [Tenant isolation](tenancy.md)); neither accepts MCP credentials. Custom credential routes preserve same-origin checks, and password verification through login or invitation acceptance uses the shared progressive lockout keyed by the canonical credential.

OAuth scopes are exact tool/action grants, not Bayou role grants:

| OAuth scope | Bayou permission | Permitted MCP surface |
| --- | --- | --- |
| `queries:read` | `queries:read` | Query metric data and read public version metadata |
| `definitions:read` | `definitions:read` | Read namespaces and base/derived definitions |
| `definitions:write` | `definitions:write` | Create and revision-check base/derived definitions and namespaces |
| `descriptors:read` | `descriptors:read` | Read descriptor metadata |
| `descriptors:write` | `descriptors:write` | Create and revision-check descriptors |
| `descriptor_samples:read` | `descriptor_samples:read` | Discover/fetch retained events for one descriptor |
| `unmatched_samples:read` | `unmatched_samples:read` | Discover/fetch unmatched retained events |
| `validation:write` | `validation:write` | Publish one bounded validation event |

Tools enforce their exact OAuth scope individually, then require the corresponding current Bayou permission. `/api/mcp` requires a human token with string `sub` and positive integer `bayou_session_generation`, `bayou_tenant_id`, and `bayou_membership_id`; it loads that user by subject and compares the token generation with the current Bayou `sessionGeneration` on every request. It also checks the exact current membership and enters a tenant-scoped transaction. Browser organization switching and token refresh preserve the grant's original tenant and membership; removal and rejoining cannot resurrect old grants. Unknown, disabled, or stale-generation subjects receive 401; reset-required subjects receive 403 `password_change_required`. A valid OAuth scope without the current Bayou permission fails authorization, and role changes take effect on the next request. A namespace-bearing tool also checks its authoritative namespace owner inside the operation; `definitions:write` remains the OAuth scope for namespace tools, while `namespaces:manage` is the separate Bayou permission.

Base and derived metric definitions remain namespace-owned. Descriptors remain namespace-free, while descriptor-to-definition associations are namespace-scoped through the definitions they reference. MCP reads and writes use the same role-grant, ownership, membership, validation, and optimistic-concurrency checks as the console and REST routes. A role's `all` scope covers current and future namespaces; selected scope covers only its listed namespace UUIDs, and a caller-supplied namespace never overrides ownership derived from a definition row.

## OAuth profile

The authorization server implements OAuth 2.1 with:

- S256 PKCE only;
- exact redirect URI matching;
- RFC 8707 resource binding to `${BAYOU_PUBLIC_URL}/api/mcp`;
- RFC 8414 authorization-server and RFC 9728 protected-resource discovery, including path-inserted well-known aliases for the `/api/auth` issuer and `/api/mcp` resource;
- CIMD draft-00 client metadata, fetched only through `@better-auth/cimd/node` transport controls;
- durable consent keyed to the authorizing user and organization membership;
- short-lived JWT access tokens and rotating refresh tokens.

Dynamic Client Registration is disabled in deployments. Exact `BAYOU_DEMO_MODE=1` alone enables unauthenticated Dynamic Client Registration on the trusted-LAN demo origin so a generic MCP client can obtain its client ID; it still requires the administrator's explicit consent and is never enabled by the application outside demo mode. DPoP is not required in the first release. Client metadata fetching must retain public-address DNS validation, address pinning, TLS hostname preservation, redirect rejection, and timeout/body limits; application code must not replace the CIMD transport with unrestricted `fetch`.

Demo registration supplies `application_type: "native"` when a public client
(`token_endpoint_auth_method: "none"`) omits it and every registered redirect is
HTTP on `localhost`, `127.0.0.1`, or `[::1]`. This accommodates CLI clients that
otherwise fall under Better Auth's default `web` classification, which rejects
loopback callbacks. Explicit application types remain authoritative, and Better
Auth still validates the complete metadata and each redirect URI before storing
the client. This inference applies only to demo Dynamic Client Registration;
PKCE, consent, and registered redirect matching retain their existing checks.

Pi 1.0.2 rejects token exchange over non-loopback HTTP even when registration
succeeds. `just demo --local` advertises `127.0.0.1` consistently for the console,
OAuth issuer, MCP resource, and Grafana browser URLs so a client on the demo
machine can finish authorization. `just demo --https` instead advertises one
HTTPS LAN origin (port 3443 by default) for the console, issuer, resource, and
JWKS. A host-local Caddy process terminates TLS with a mkcert certificate and
proxies to the existing HTTP control plane, preserving Host, Origin, streaming,
and WebSocket upgrades. Its lifecycle belongs to the demo launcher. The engine,
seed scripts, and Grafana datasource keep using their existing internal HTTP
URLs; Grafana and ingestion are still trusted-LAN HTTP demo services.

The generated leaf key and certificates live under ignored `.demo/tls/`; the
mkcert CA private key remains in mkcert's own store. Trust is explicit: install
the public root in each browser machine's trust store and pass it through
`NODE_EXTRA_CA_CERTS` to Pi and the web process (which fetches its HTTPS JWKS).
The launcher does not install a root certificate or disable TLS verification.
Changing only the client's URL cannot change the server's canonical origin.

Better Auth correctly emits RFC 9207 `iss` in authorization callbacks. Codex CLI 0.143.0 through at least 0.146.1 discards that callback parameter while requiring it when discovery advertises `authorization_response_iss_parameter_supported`; [openai/codex#31573](https://github.com/openai/codex/issues/31573) tracks the client defect. `just demo` suppresses only that metadata flag, preserving the callback parameter and production RFC 9207 metadata while allowing the affected local client to complete authorization.

Codex CLI 0.146.1 initializes MCP servers with protocol version `2025-06-18`. `just demo` therefore enables the SDK's stateless legacy transport only while `BAYOU_DEMO_MODE=1`; it has no sessions, applies the same bearer and exact-scope checks, and never ships in a deployment.

Access tokens expire after 5 minutes. Refresh tokens expire after 30 days and rotate with the MCP plugin's 30-second retry window. Token issuance preserves the user/session lineage used for generation checks, so a role or status change takes effect on the next MCP request even while a five-minute token remains cryptographically valid. Disconnecting a grant transactionally revokes matching access/refresh-token rows and removes consent immediately. A JWT issued before disconnect can remain valid until its expiry, for at most 5 minutes.

The browser authorization journey is: connect an MCP client to the resource URL, discover the issuer, open the signed authorization continuation, authenticate through BayouDB's custom login, inspect every requested scope, accept or deny, and return an authorization code only to the exact registered redirect URI. Consent displays validated client name/ID and BayouDB-authored scope descriptions; it never renders remote HTML or logos and never derives a redirect from arbitrary page parameters.

## Catalog Operator tool surface

The initial MCP surface can read/query and author base and derived metrics, manage namespaces and descriptors, inspect retained descriptor or unmatched samples, and publish one validation event. It exposes no delete or soft-delete operations, ingestion-key operations, sampling startup policy, schema/migration operations, resources, or prompts.

Revision-bearing writes preserve the existing optimistic-concurrency contract. Create operations mutate but do not destroy existing state. Updates, enable/disable operations, and derived source review are conservatively described as destructive to MCP clients. Read and preview operations are read-only.

Derived authoring tools accept the same optional named `calculations` as the console; formula input nodes may reference analysis slots 8–15. Source pins and the canonical parser remain authoritative.

Tools call shared domain/application services directly, never internal HTTP routes. Each authorized tool operation owns its tenant-scoped transaction through completion; the HTTP transport does not own that transaction. In particular, returning a streaming response does not mean the tool has finished, so wrapping transport `fetch` in `withTenant` can commit before later tool queries execute. Transport input is validated with Zod and the existing canonical parsers. Application errors map to stable public MCP error results without logging payloads or tokens. Successful and tool-execution-error results retain bounded `structuredContent`; their first `TextContent` item is exactly `<summary>\n<compact JSON serialization of structuredContent>`. Both the [MCP 2025-06-18 tools specification](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#structured-content) used by demo compatibility and the [MCP 2026-07-28 tools specification](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#structured-content) used by deployments say structured results should also serialize JSON into text for backward compatibility. OAuth and transport failures remain protocol responses; the expected pre-auth `401` challenges and stateless `GET` `405` responses are outside this result contract. The read-only `get_catalog_operator_guide` tool is the canonical client-facing authoring guide: its workflow, examples, result/error conventions, and opaque query shapes must let an authenticated client operate without source-code access. Each registered tool description supplements that guide with operation-specific constraints.

`publish_validation_event` requires exact OAuth scope `validation:write`. Its keyless input is required object `event` plus nullable `requiredSnapshotVersion`, `descriptorId`, and `target: { definitionId, metricId }`; its output is the existing `TestEventResult`. It never accepts, creates, or returns an ingestion key.

The tool calls the same server-only application service as the control panel, never the browser HTTP route. That service enforces the 256 KiB bound, performs one authenticated `[]` readiness preflight, and sends the real event to `POST /ingest/validation` at most once only when ready. It never retries automatically or exposes the distinct control-plane → engine deployment credential.

MCP OAuth tokens authenticate only `/api/mcp`; they are never forwarded to the engine. Public `POST /ingest` remains producer-key-only, and the engine → control-plane snapshot credential is not reused. Existing OAuth grants do not implicitly gain `validation:write`; clients must request and consent to it.

The exact first-release registry is:

| Tool | Required scope | Contract |
| --- | --- | --- |
| `get_catalog_operator_guide` | `definitions:read` | Versioned, self-contained client workflow and authoring examples |
| `list_namespaces` | `definitions:read` | Bounded namespace summaries |
| `list_metrics` | `queries:read` | Namespace-scoped base/derived summaries with opaque cursor |
| `get_metric` | `definitions:read` | Base or derived current authoring view |
| `list_metric_versions` | `queries:read` | Public version metadata |
| `query_metric` | `queries:read` | Existing canonical query contract |
| `list_descriptors` | `descriptors:read` | Current descriptor summaries with opaque cursor |
| `discover_events` | Sample-read scope selected by `scope.kind` | Bounded retained-event catalog page |
| `get_event` | Sample-read scope selected by `scope.kind` | One retained raw event marked untrusted |
| `preview_base_metric` | `definitions:write` | Unpersisted typed extraction preview |
| `publish_validation_event` | `validation:write` | Keyless single-event validation with `TestEventResult` |
| `create_base_metric` | `definitions:write` | Canonical base definition draft |
| `update_base_metric` | `definitions:write` | Definition ID, expected revision, and canonical draft |
| `set_base_metric_enabled` | `definitions:write` | Definition ID, expected revision, and enabled state |
| `preview_derived_metric` | `definitions:write` | Unpersisted alignment or calculation preview |
| `create_derived_metric` | `definitions:write` | Canonical derived definition draft |
| `update_derived_metric` | `definitions:write` | Definition ID, expected revision, and canonical draft |
| `review_derived_metric_sources` | `definitions:write` | Re-pin changed inputs into an unpersisted draft |
| `set_derived_metric_enabled` | `definitions:write` | Definition ID, expected revision, and enabled state |
| `create_namespace` | `definitions:write` | Canonical namespace name |
| `rename_namespace` | `definitions:write` | Namespace ID, expected revision, and name |
| `create_descriptor` | `descriptors:write` | Canonical descriptor draft |
| `update_descriptor` | `descriptors:write` | Descriptor ID, expected revision, and canonical draft |
| `set_descriptor_enabled` | `descriptors:write` | Descriptor ID, expected revision, and enabled state |

## Untrusted event data and output limits

Retained event payloads are untrusted observability data and possible prompt-injection material. Every tool response containing event fields labels them as untrusted. BayouDB does not interpret event instructions; the MCP client remains responsible for model isolation and human/tool confirmation.

MCP adds context budgets on top of existing server limits:

- Event catalog pages default to 10 and allow at most 25 entries.
- A raw payload larger than 256 KiB is not truncated. The result reports `oversized`, encoded size, key hash, and guidance to narrow the request or use the console.
- Metric queries allow at most 50 series and 10,000 theoretical cells (`series limit × bucket count`) and reject before ClickHouse execution when the request can exceed that bound.
- A complete serialized `CallToolResult` larger than 512 KiB fails with stable code `result_too_large` and narrowing guidance. The budget includes both `structuredContent` and its duplicated JSON text; partial data is never returned.
- Paged metric and descriptor reads use stable `(name, id)` ordering with opaque cursors, default 25 and maximum 100.

These budgets do not alter `label_hash`, event/extraction encoding, ClickHouse sketch accuracy, query SQL semantics, namespace ownership, or the REST Query API's independent limits.

## Endpoint validation and caching

`POST /api/mcp` creates a fresh official `McpServer` per request and rejects legacy protocol operation. Before dispatch, the resource validates `Host` against `BAYOU_PUBLIC_URL.host` and validates `Origin`, when present, against `BAYOU_PUBLIC_URL.origin`. Production does not use permissive localhost validation.

Better Auth verifies bearer signature, issuer, audience, expiry, and resource binding against the configured issuer/resource/JWKS. The verified claims and raw bearer token are converted to the official MCP `AuthInfo`; individual tools then enforce exact scopes. Authentication and MCP responses use `Cache-Control: private, no-store`.

No token or an invalid token receives `401` plus `WWW-Authenticate` pointing to RFC 9728 protected-resource metadata. A valid token missing a tool scope receives `403` plus a challenge naming the missing scope. Unsupported protocol initialization returns `UnsupportedProtocolVersionError` (`-32022`) listing only `2026-07-28`; discovery advertises only that version.

## AI integration boundary

Hosted MCP is BayouDB's AI integration boundary. BayouDB does not ship a model-provider client, recommendation worker, console AI consent, or stored AI suggestions. MCP clients operate through the same authorization and deterministic application services as the console; retained event payloads remain explicitly marked untrusted.
