import { expect, test } from "bun:test";

import { MAX_CLICKHOUSE_RESPONSE_BYTES } from "@/lib/clickhouse/client";
import { ApplicationError } from "@/lib/errors/application-error";
import type { QueryResponse } from "@/lib/query/types";
import { POST, POSTUsing } from "./route";

test("query route authenticates before parsing or reaching storage", async () => {
  const previousDb = process.env.DATABASE_URL;
  const previousClickHouse = process.env.CLICKHOUSE_URL;
  delete process.env.DATABASE_URL;
  process.env.CLICKHOUSE_URL = "http://127.0.0.1:1";
  try {
    const response = await POST(new Request("http://localhost/api/query/v1", { method: "POST", body: "not json" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  } finally {
    if (previousDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousDb;
    if (previousClickHouse === undefined) delete process.env.CLICKHOUSE_URL; else process.env.CLICKHOUSE_URL = previousClickHouse;
  }
});

test("dependency order prevents denied or malformed requests from reaching query storage", async () => {
  let executions = 0;
  const execute = async (): Promise<QueryResponse> => {
    executions += 1;
    throw new Error("storage must not run");
  };
  const denied = await POSTUsing(new Request("http://localhost/api/query/v1", { method: "POST", body: "{}" }), {
    authorize: async () => { throw new ApplicationError("forbidden", "Capability required"); },
    execute,
  });
  expect(denied.status).toBe(403);
  expect(executions).toBe(0);

  const malformed = await POSTUsing(new Request("http://localhost/api/query/v1", { method: "POST", body: "not json" }), {
    authorize: async () => ({ subject: "machine", capabilities: ["queries:read"], expiresAt: new Date(8640000000000000) }),
    execute,
  });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: { code: "validation", message: "Request validation failed", fields: { body: ["must be valid JSON"] } } });
  expect(executions).toBe(0);
});

test("requires namespaceId before execution and preserves it in the response envelope", async () => {
  const namespaceId = "018f47a8-20cf-7af7-8f14-4fe57df09800";
  const definitionId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
  const authorize = async () => ({ subject: "machine", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) });
  let executions = 0;
  const execute = async (): Promise<QueryResponse> => {
    executions += 1;
    return {
      apiVersion: "v1",
      source: { namespaceId, kind: "metric", definitionId },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      series: [],
    };
  };
  const body = {
    source: { kind: "metric", definitionId, aggregation: { kind: "sum" } },
    from: "2027-01-15T08:00:00Z",
    to: "2027-01-15T09:00:00Z",
  };
  const missing = await POSTUsing(new Request("http://localhost/api/query/v1", { method: "POST", body: JSON.stringify(body) }), { authorize, execute });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({ error: { fields: { namespaceId: ["must be a UUID"] } } });
  expect(executions).toBe(0);

  const accepted = await POSTUsing(new Request("http://localhost/api/query/v1", {
    method: "POST",
    body: JSON.stringify({ ...body, namespaceId }),
  }), { authorize, execute });
  expect(accepted.status).toBe(200);
  expect((await accepted.json()).source).toEqual({ namespaceId, kind: "metric", definitionId });
  expect(executions).toBe(1);
});

test("a source resolved outside the named namespace is a 404", async () => {
  const namespaceId = "018f47a8-20cf-7af7-8f14-4fe57df09800";
  const definitionId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
  let executions = 0;
  const response = await POSTUsing(new Request("http://localhost/api/query/v1", {
    method: "POST",
    body: JSON.stringify({
      namespaceId,
      source: { kind: "metric", definitionId, aggregation: { kind: "sum" } },
      from: "2027-01-15T08:00:00Z",
      to: "2027-01-15T09:00:00Z",
    }),
  }), {
    authorize: async () => ({ subject: "machine", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) }),
    execute: async () => {
      executions += 1;
      throw new ApplicationError("not_found", "Metric not found");
    },
  });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: { code: "not_found", message: "Metric not found" } });
  expect(executions).toBe(1);
});

test("serialized responses accept exactly 8 MiB and reject the next byte", async () => {
  const definitionId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
  const namespaceId = "018f47a8-20cf-7af7-8f14-4fe57df09800";
  const request = () => new Request("http://localhost/api/query/v1", {
    method: "POST",
    body: JSON.stringify({
      namespaceId,
      source: { kind: "metric", definitionId, aggregation: { kind: "sum" } },
      from: "2027-01-15T08:00:00Z",
      to: "2027-01-15T09:00:00Z",
      groupBy: [],
      filters: [],
    }),
  });
  const result = (labelBytes: number): QueryResponse => ({
    apiVersion: "v1",
    source: { namespaceId, kind: "metric", definitionId },
    from: "2027-01-15T08:00:00.000Z",
    to: "2027-01-15T09:00:00.000Z",
    series: [{
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      version: 1,
      measurement: { kind: "aggregate", aggregation: "sum" },
      labels: { boundary: "x".repeat(labelBytes) },
      points: [{ bucket: "2027-01-15T08:00:00.000Z", value: 1 }],
    }],
  });
  const fixedBytes = Buffer.byteLength(JSON.stringify(result(0)));
  const dependencies = (size: number) => ({
    authorize: async () => ({ subject: "machine", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) }),
    execute: async () => result(size),
  });

  const exact = await POSTUsing(request(), dependencies(MAX_CLICKHOUSE_RESPONSE_BYTES - fixedBytes));
  expect(exact.status).toBe(200);
  expect(Buffer.byteLength(await exact.text())).toBe(MAX_CLICKHOUSE_RESPONSE_BYTES);

  const over = await POSTUsing(request(), dependencies(MAX_CLICKHOUSE_RESPONSE_BYTES - fixedBytes + 1));
  expect(over.status).toBe(400);
  expect(over.headers.get("cache-control")).toBe("private, no-store");
  expect(await over.json()).toEqual({
    error: { code: "validation", message: "Request validation failed", fields: { pointLimit: ["serialized result exceeds 8 MiB"] } },
  });
});

test("a derived body reaches the service and the removed flat body is rejected without storage", async () => {
  const definitionId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
  const namespaceId = "018f47a8-20cf-7af7-8f14-4fe57df09800";
  const authorize = async () => ({ subject: "machine", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) });
  const post = (body: unknown, execute: () => Promise<QueryResponse>) =>
    POSTUsing(new Request("http://localhost/api/query/v1", { method: "POST", body: JSON.stringify(body) }), { authorize, execute });

  let dispatched: unknown;
  const derived = await post(
    {
      namespaceId,
      source: { kind: "derived_metric", definitionId },
      from: "2027-01-15T08:00:00Z",
      to: "2027-01-15T09:00:00Z",
    },
    async () => {
      dispatched = "derived";
      return {
        apiVersion: "v1",
        source: { namespaceId, kind: "derived_metric", definitionId },
        from: "2027-01-15T08:00:00.000Z",
        to: "2027-01-15T09:00:00.000Z",
        series: [],
      };
    },
  );
  expect(derived.status).toBe(200);
  expect(dispatched).toBe("derived");

  let executions = 0;
  const execute = async (): Promise<QueryResponse> => {
    executions += 1;
    throw new Error("storage must not run");
  };
  for (const body of [
    // The removed flat shape.
    { definitionId, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z", aggregation: { kind: "sum" } },
    // A caller-chosen aggregation on a derived source.
    { source: { kind: "derived_metric", definitionId, aggregation: { kind: "sum" } }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z" },
    // Cross-version arithmetic has no meaning for a derived metric.
    { source: { kind: "derived_metric", definitionId, version: { mode: "all" } }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z" },
  ]) {
    const rejected = await post(body, execute);
    const text = await rejected.text();
    expect(rejected.status).toBe(400);
    expect(JSON.parse(text).error.code).toBe("validation");
    expect(text).not.toContain("SELECT");
  }
  expect(executions).toBe(0);
});

test("revoked or malformed machine credentials fail closed before storage", async () => {
  const previous = process.env.BAYOU_QUERY_KEY_SHA256;
  process.env.BAYOU_QUERY_KEY_SHA256 = "";
  try {
    const response = await POST(new Request("http://localhost/api/query/v1", {
      method: "POST",
      headers: { authorization: `Bearer byq_${"A".repeat(43)}` },
      body: "{}",
    }));
    expect(response.status).toBe(401);
  } finally {
    if (previous === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256; else process.env.BAYOU_QUERY_KEY_SHA256 = previous;
  }
});
