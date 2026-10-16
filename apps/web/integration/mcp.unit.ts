import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as databaseClient from "../lib/db/client";
import type { Database } from "../lib/db/client";
import { mcp } from "@better-auth/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { ApplicationError } from "../lib/errors/application-error";
import { catalogOperatorGuide } from "../lib/mcp/catalog-operator-guide";
import { createBayouMcpServer } from "../lib/mcp/server";
import { runMcpTool } from "../lib/mcp/tools/common";
import { assertMcpQueryBudget } from "../lib/mcp/tools/read";
import { MCP_TOOL_SCOPES, requiredMcpToolScope } from "../lib/mcp/tools/scopes";
import { QueryValidationError } from "../lib/query/contract";
import type { UserPrincipal } from "../lib/auth/session";

const queryPrincipal: UserPrincipal = { tenantId: "default",
  kind: "user",
  subject: "unit-user",
  name: "Unit User",
  email: "unit@example.com",
  roles: [{
    id: "unit-query-role",
    name: "Unit Query",
    systemKey: null,
    permissions: ["queries:read"],
    namespaceAccess: { kind: "all" },
  }],
  passwordChangeRequired: false,
};
const queryAuth = {
  http: {
    authInfo: {
      scopes: ["queries:read"],
      extra: { principal: queryPrincipal },
    },
  },
};


const EXPECTED_TOOLS = [
  "create_base_metric",
  "create_derived_metric",
  "create_descriptor",
  "create_namespace",
  "discover_events",
  "get_catalog_operator_guide",
  "get_event",
  "get_metric",
  "list_descriptors",
  "list_metric_versions",
  "list_metrics",
  "list_namespaces",
  "preview_base_metric",
  "preview_derived_metric",
  "publish_validation_event",
  "query_metric",
  "rename_namespace",
  "review_derived_metric_sources",
  "set_base_metric_enabled",
  "set_derived_metric_enabled",
  "set_descriptor_enabled",
  "update_base_metric",
  "update_derived_metric",
  "update_descriptor",
].sort();

let closeCurrent: (() => Promise<void>) | undefined;
let databaseSpy: ReturnType<typeof spyOn<typeof databaseClient, "getSystemDb">>;
beforeEach(() => {
  databaseSpy = spyOn(databaseClient, "getSystemDb").mockReturnValue({
    transaction: async (run: (tx: unknown) => Promise<unknown>) => run({ execute: async () => [] }),
  } as unknown as Database);
});
afterEach(async () => {
  databaseSpy.mockRestore();
  await closeCurrent?.();
  closeCurrent = undefined;
});

describe("BayouDB MCP server", () => {
  test("publishes only the Catalog Operator tool allowlist", async () => {
    const server = createBayouMcpServer();
    const client = new Client({ name: "registry-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeCurrent = async () => {
      await client.close();
      await server.close();
    };

    const result = await client.listTools();
    expect(result.tools).toHaveLength(24);
    expect(result.tools.map(({ name }) => name).sort()).toEqual(EXPECTED_TOOLS);
    expect(result.tools.some(({ name }) => name.includes("delete"))).toBeFalse();
    expect(result.tools.every((tool) => tool.outputSchema !== undefined)).toBeTrue();
    expect(Object.keys(MCP_TOOL_SCOPES).sort()).toEqual(EXPECTED_TOOLS);
    const toolsByName = new Map(result.tools.map((tool) => [tool.name, tool]));
    expect(toolsByName.get("get_catalog_operator_guide")).toMatchObject({
      annotations: { readOnlyHint: true },
      description: expect.stringContaining("self-contained client guide"),
    });
    expect(toolsByName.get("query_metric")?.description).toContain("get_catalog_operator_guide");
    expect(toolsByName.get("preview_base_metric")?.annotations?.readOnlyHint).toBeTrue();
    expect(toolsByName.get("preview_derived_metric")?.annotations?.readOnlyHint).toBeTrue();
    expect(toolsByName.get("create_base_metric")?.annotations?.destructiveHint).toBeFalse();
    expect(toolsByName.get("update_base_metric")?.annotations?.destructiveHint).toBeTrue();
    expect(toolsByName.get("publish_validation_event")).toMatchObject({
      title: "Publish validation event",
      description: "Publish one JSON object as a real ingest through the authenticated validation path and return collection diagnostics. Matching metric rows and enabled retained samples are written. When validating a new or updated metric, supply snapshotVersion, definitionId, and metricId from that mutation so BayouDB waits for engine propagation. This never creates or accepts an ingestion key and never retries the event automatically.",
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: "object",
        required: ["event"],
        properties: {
          event: { type: "object" },
          requiredSnapshotVersion: {
            anyOf: [
              { type: "string", pattern: "^(?:0|[1-9]\\d*)$" },
              { type: "null" },
            ],
          },
          descriptorId: {
            anyOf: [
              { type: "string", format: "uuid" },
              { type: "null" },
            ],
          },
          target: {
            anyOf: [
              {
                type: "object",
                required: ["definitionId", "metricId"],
              },
              { type: "null" },
            ],
          },
        },
      },
    });
    const validationProperties = toolsByName.get("publish_validation_event")
      ?.inputSchema.properties;
    expect(Object.keys(validationProperties ?? {}).sort()).toEqual([
      "descriptorId",
      "event",
      "requiredSnapshotVersion",
      "target",
    ]);
    expect(MCP_TOOL_SCOPES.publish_validation_event).toBe("validation:write");
    expect(catalogOperatorGuide.version).toBe(3);
    expect(catalogOperatorGuide.workflow.length).toBeGreaterThanOrEqual(8);
    expect(catalogOperatorGuide.toolGroups.validation).toEqual(["publish_validation_event"]);
  });

  test("rejects missing required inputs for every parameterized tool before execution", async () => {
    const parameterizedTools = EXPECTED_TOOLS.filter((name) => ![
      "get_catalog_operator_guide",
      "list_descriptors",
      "list_metrics",
      "list_namespaces",
    ].includes(name));
    const server = createBayouMcpServer();
    const client = new Client({ name: "parser-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeCurrent = async () => {
      await client.close();
      await server.close();
    };
    for (const name of parameterizedTools) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError, name).toBeTrue();
    }
  });

  test("enforces canonical names on writes while leaving equation preview names permissive", async () => {
    const server = createBayouMcpServer();
    const client = new Client({ name: "metric-name-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeCurrent = async () => {
      await client.close();
      await server.close();
    };
    const draft = {
      namespaceId: "00000000-0000-4000-8000-000000000001",
      name: "Checkout latency",
      description: null,
      enabled: true,
      outputUnit: null,
      inputs: [{
        slot: 0,
        alias: "requests",
        sourceDefinitionId: "00000000-0000-4000-8000-000000000002",
        sourceMetricVersionId: "00000000-0000-4000-8000-000000000003",
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "omit",
      }],
      driverSlot: 0,
      outputDimensions: [],
      formulaAst: { kind: "input", slot: 0 },
    };

    const create = await client.callTool({ name: "create_derived_metric", arguments: { draft } });
    expect(create.isError).toBeTrue();
    expect(JSON.stringify(create.content)).toContain("Use 1–63 lowercase letters");

    const preview = await client.callTool({
      name: "preview_derived_metric",
      arguments: { draft: { ...draft, name: "" }, query: {}, stage: "alignment" },
    });
    expect(preview.isError).toBeTrue();
    expect(JSON.stringify(preview.content)).not.toContain("Use 1–63 lowercase letters");
  });

  test("maps every fixed-scope tool and both retained-event scope kinds", () => {
    for (const [toolName, scope] of Object.entries(MCP_TOOL_SCOPES)) {
      if (scope === null) continue;
      expect(requiredMcpToolScope(toolName, {})).toBe(scope);
    }
    for (const toolName of ["discover_events", "get_event"]) {
      expect(requiredMcpToolScope(toolName, {
        scope: { kind: "descriptor" },
      })).toBe("descriptor_samples:read");
      expect(requiredMcpToolScope(toolName, {
        scope: { kind: "unmatched" },
      })).toBe("unmatched_samples:read");
    }
  });

  test("maps sample tools to their scope kind without guessing malformed input", () => {
    expect(requiredMcpToolScope("discover_events", {
      scope: { kind: "descriptor", descriptorId: "ignored-here" },
    })).toBe("descriptor_samples:read");
    expect(requiredMcpToolScope("get_event", {
      scope: { kind: "unmatched" },
    })).toBe("unmatched_samples:read");
    expect(requiredMcpToolScope("get_event", {
      scope: { kind: "invalid" },
    })).toBeNull();
  });

  test("checks scope before invoking a handler", async () => {
    let invoked = false;
    await expect(runMcpTool(
      queryAuth,
      "definitions:write",
      "definitions:write",
      "should not run",
      () => {
        invoked = true;
        return { ok: true };
      },
    )).rejects.toThrow();
    expect(invoked).toBeFalse();
  });

  test("returns bounded structured success results", async () => {
    await expect(runMcpTool(
      queryAuth,
      "queries:read",
      "queries:read",
      "Query complete.",
      () => ({ ok: true }),
    )).resolves.toEqual({
      content: [{ type: "text", text: "Query complete.\n{\"ok\":true}" }],
      structuredContent: { ok: true },
    });
  });

  test("maps public domain and query validation failures without leaking exceptions", async () => {
    const auth = queryAuth;
    const conflict = await runMcpTool(
      auth,
      "queries:read",
      "queries:read",
      "unused",
      () => {
        throw new ApplicationError("conflict", "Revision is stale");
      },
    );
    expect(conflict).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "conflict", message: "Revision is stale" } },
    });
    const invalid = await runMcpTool(
      auth,
      "queries:read",
      "queries:read",
      "unused",
      () => {
        throw new QueryValidationError({ range: ["must be bounded"] });
      },
    );
    expect(invalid).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "validation",
          fields: { range: ["must be bounded"] },
        },
      },
    });
    expect(invalid.content[0]?.text).toBe(
      `validation: Request validation failed\n${JSON.stringify(invalid.structuredContent)}`,
    );
  });

  test("returns a stable error instead of serializing an oversized tool result", async () => {
    const result = await runMcpTool(
      queryAuth,
      "queries:read",
      "queries:read",
      "unused",
      () => ({ payload: "x".repeat(300 * 1024) }),
    );
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "validation",
          details: {
            code: "result_too_large",
          },
        },
      },
    });
    const oversizedError = result.structuredContent.error as { details: { guidance: string } };
    expect(oversizedError.details.guidance).toBe("Narrow the time range, filters, series limit, or page size and retry.");
    expect(result.content[0]?.text).toBe(
      `validation: Tool result exceeds the MCP context budget\n${JSON.stringify(result.structuredContent)}`,
    );
  });
  test("rejects query budgets before execution at both MCP caps", () => {
    expect(() => assertMcpQueryBudget({
      seriesLimit: 51,
      bucketSeconds: 60,
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T01:00:00Z",
    })).toThrow("Request validation failed");
    expect(() => assertMcpQueryBudget({
      seriesLimit: 50,
      bucketSeconds: 1,
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T00:03:21Z",
    })).toThrow("Request validation failed");
    expect(() => assertMcpQueryBudget({
      seriesLimit: 50,
      bucketSeconds: 1,
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T00:03:20Z",
    })).not.toThrow();
  });

});

describe("MCP trusted-demo dependency patch", () => {
  const options: Parameters<typeof mcp>[0] = {
    loginPage: "/login",
    consentPage: "/oauth/consent",
    resource: "http://192.0.2.10:3100/api/mcp",
    scopes: ["definitions:read"],
  };

  test("retains upstream HTTPS rejection unless the caller opts in explicitly", () => {
    expect(() => mcp(options)).toThrow(
      "MCP resource URL must use HTTPS, except for localhost or loopback IP development URLs",
    );
    expect(() => mcp({ ...options, allowInsecureHttp: true })).not.toThrow();
  });
});
