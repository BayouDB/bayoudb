import * as databaseClient from "../lib/db/client";
import { withTenantUsing, type Database } from "../lib/db/client";
import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import {
  POST as post,
  createMcpTransportHandler,
} from "../app/api/mcp/route";


const authInfo = {
  token: "test-token",
  clientId: "test-client",
  scopes: [],
  resource: new URL("http://127.0.0.1:3000/api/mcp"),
  extra: {
    principal: {
      tenantId: "default",
      kind: "user" as const,
      subject: "deployment-admin",
      name: "Deployment administrator",
      email: "deployment-admin@bayoudb.invalid",
      roles: [{
        id: "administrator-role",
        name: "Administrator",
        systemKey: "administrator" as const,
        permissions: [],
        namespaceAccess: { kind: "all" as const },
      }],
      passwordChangeRequired: false,
      authentication: {
        kind: "browser" as const,
        sessionId: "session",
        expiresAt: new Date(Date.now() + 60_000),
      },
    },
  },
};
const originalFetch = globalThis.fetch;
const originalValidationUrl = process.env.BAYOU_VALIDATION_INGEST_URL;
const originalValidationToken = process.env.BAYOU_VALIDATION_INGEST_TOKEN;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
  if (originalValidationUrl === undefined) delete process.env.BAYOU_VALIDATION_INGEST_URL;
  else process.env.BAYOU_VALIDATION_INGEST_URL = originalValidationUrl;
  if (originalValidationToken === undefined) delete process.env.BAYOU_VALIDATION_INGEST_TOKEN;
  else process.env.BAYOU_VALIDATION_INGEST_TOKEN = originalValidationToken;
});

beforeAll(() => {
  process.env.BAYOU_PUBLIC_URL = "http://127.0.0.1:3000";
  process.env.BAYOU_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.BAYOU_ADMIN_USERNAME = "admin";
  process.env.BAYOU_ADMIN_PASSWORD = "unit-test-admin-password";
  process.env.DATABASE_URL ??= "postgres://bayou:bayou_dev_password@127.0.0.1:5432/bayoudb";
});

function toolCallRequest(name: string, args: Record<string, unknown>) {
  return new Request("http://127.0.0.1:3000/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "validation-route-test",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

const validationReport = {
  accepted: 1,
  rejected: [],
  rows: 1,
  groups: [],
  diagnostics: {
    snapshot_version: "12",
    events_with_descriptor_match: 1,
    descriptor_matches: 1,
    candidate_evaluations: 1,
    filter_passed: 0,
    filter_skipped: 0,
    filter_failed: 0,
    source_missed: 0,
    value_misses: 0,
    array_item_candidates: 0,
    array_items_missed: 0,
    array_items_failed: 0,
    rows_emitted: 1,
    empty_arrays: 0,
    extraction_failures: {},
    planned_sample_count: 0,
    planned_samples: [],
    planned_samples_truncated: false,
  },
};

function request(headers: HeadersInit = {}) {
  return new Request("http://127.0.0.1:3000/api/mcp", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
}

function legacyInitializeRequest() {
  return new Request("http://127.0.0.1:3000/api/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "0.146.1" },
      },
    }),
  });
}

describe("POST /api/mcp perimeter", () => {
  test("rejects an untrusted Host before bearer verification", async () => {
    const response = await post(request({ host: "untrusted.example" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: "Host is not allowed" } });
  });

  test("rejects an untrusted browser Origin before bearer verification", async () => {
    const response = await post(request({ origin: "https://untrusted.example" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: "Origin is not allowed" } });
  });

  test("serves Codex's 2025 protocol through the stateless compatibility transport", async () => {
    const response = await createMcpTransportHandler("stateless").fetch(
      legacyInitializeRequest(),
      { authInfo },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"protocolVersion":"2025-06-18"');
  });

  test("keeps a legacy multi-query tool inside its tenant transaction until completion", async () => {
    let transactionOpen = false;
    let queries = 0;
    const definitionId = "00000000-0000-4000-8000-000000000001";
    const namespaceId = "00000000-0000-4000-8000-000000000002";
    const database = {
      transaction: async (run: (tx: unknown) => Promise<unknown>) => {
        transactionOpen = true;
        try {
          return await run({
            execute: async () => [],
            select: () => {
              const query: Record<string, unknown> = {};
              for (const method of ["from", "innerJoin", "leftJoin", "where", "orderBy", "limit"]) {
                query[method] = () => query;
              }
              query.then = async (resolve: (rows: unknown[]) => void, reject: (error: Error) => void) => {
                await new Promise((done) => setTimeout(done, 10));
                if (!transactionOpen) return reject(new Error("query after transaction committed"));
                queries++;
                resolve(queries === 1 ? [{ id: definitionId, name: "events" }] : [{
                  id: definitionId, namespaceId, name: "events", description: null,
                  enabled: true, revision: 1, metricId: definitionId, version: 1,
                  rowSourceKind: "event", rowSourceExpression: null,
                  descriptorId: null, descriptorName: null, descriptorEnabled: null,
                }]);
              };
              return query;
            },
          });
        } finally {
          transactionOpen = false;
        }
      },
    } as unknown as Database;
    spyOn(databaseClient, "getSystemDb").mockReturnValue(database);
    const legacyRequest = new Request("http://127.0.0.1:3000/api/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {
        name: "list_metrics", arguments: { namespaceId, kind: "base" },
      } }),
    });
    const response = await createMcpTransportHandler("stateless").fetch(
      legacyRequest,
      { authInfo: { ...authInfo, scopes: ["queries:read"] } },
    );
    const body = await response.text();
    expect(body).toContain('"definitionId":"' + definitionId + '"');
    expect(body).not.toContain('"isError":true');
    expect(queries).toBe(2);
    expect(transactionOpen).toBeFalse();
  });

  test("keeps deployments strict about the 2025 protocol", async () => {
    const response = await createMcpTransportHandler("reject").fetch(
      legacyInitializeRequest(),
      { authInfo },
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  test("rejects publish_validation_event without validation:write before validation fetch", async () => {
    const fetcher = mock((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(Response.json(validationReport)));
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const response = await createMcpTransportHandler("reject").fetch(
      toolCallRequest("publish_validation_event", { event: { amount: 49.5 } }),
      { authInfo },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: {
        isError: true,
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("publishes a scoped keyless validation event with matching text and structured content", async () => {
    process.env.BAYOU_VALIDATION_INGEST_URL = "http://127.0.0.1:8080/ingest/validation";
    process.env.BAYOU_VALIDATION_INGEST_TOKEN = "validation-route-unit-token";
    const fetcher = mock((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(Response.json(validationReport)));
    globalThis.fetch = fetcher as unknown as typeof fetch;
    const scopedDatabase = { transaction: async (run: (tx: unknown) => Promise<Response>) => run({ execute: async () => [] }) } as unknown as Database;
    const response = await withTenantUsing(scopedDatabase, "default", () => createMcpTransportHandler("reject").fetch(
      toolCallRequest("publish_validation_event", { event: { amount: 49.5 } }),
      { authInfo: { ...authInfo, scopes: ["validation:write"] } },
    ));
    expect(response.status).toBe(200);
    const structuredContent = {
      result: {
        outcome: "report",
        upstreamStatus: 200,
        report: validationReport,
      },
    };
    expect(await response.json()).toMatchObject({
      result: {
        content: [{
          type: "text",
          text: `Validation event submission completed.\n${JSON.stringify(structuredContent)}`,
        }],
        structuredContent,
      },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]?.[1]?.body).toBe("[]");
    expect(fetcher.mock.calls[1]?.[1]?.body).toEqual(
      new TextEncoder().encode(JSON.stringify({ amount: 49.5 })),
    );
  });
});
