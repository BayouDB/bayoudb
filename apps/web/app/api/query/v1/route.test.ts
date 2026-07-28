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

test("serialized responses accept exactly 8 MiB and reject the next byte", async () => {
  const definitionId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
  const request = () => new Request("http://localhost/api/query/v1", {
    method: "POST",
    body: JSON.stringify({ definitionId, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z", aggregation: { kind: "sum" }, groupBy: [], filters: [] }),
  });
  const result = (labelBytes: number): QueryResponse => ({
    apiVersion: "v1", definitionId, from: "2027-01-15T08:00:00.000Z", to: "2027-01-15T09:00:00.000Z",
    series: [{ metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b", version: 1, labels: { boundary: "x".repeat(labelBytes) }, points: [{ bucket: "2027-01-15T08:00:00.000Z", value: 1 }] }],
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
