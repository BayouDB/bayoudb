## Target
MCP server instructions and tool metadata in `apps/web/lib/mcp/server.ts`, `apps/web/lib/mcp/tools/read.ts`, and `apps/web/lib/mcp/tools/write.ts`.

## Dependents (3)
- `apps/web/lib/mcp/server.ts`: creates the server and publishes the server-wide instructions to every MCP client.
- `apps/web/lib/mcp/tools/read.ts`: registers 8 read/query tools consumed through the MCP `tools/list` contract.
- `apps/web/lib/mcp/tools/write.ts`: registers 17 authoring/mutation tools consumed through the MCP `tools/list` contract.

## Affected Stories
- No `specs/release-plan.yaml` or epic capsules are present in this repository.
- Existing MCP integration coverage is the applicable ownership boundary.

## Test Coverage
- `apps/web/integration/mcp.unit.ts`: checks the 25-tool allowlist and selected annotations.
- `apps/web/integration/mcp.live.ts`: checks authenticated `tools/list` transport and selected tool calls.
- Gap: no test asserts that server instructions and tool descriptions give standalone clients an actionable authoring workflow; generic passthrough output schemas do not describe response shapes.

## Risk: High
The target is the shared public MCP discovery surface for all 25 tools; unclear guidance can cause unsafe, invalid, or incomplete client operations even when transport and handlers are correct.

## Recommended action
Define a concise server-wide workflow plus exact per-tool semantics and examples for opaque request/draft shapes. Add discovery-contract tests covering instructions, tool descriptions, and public schemas before relying on the MCP surface as standalone documentation.
