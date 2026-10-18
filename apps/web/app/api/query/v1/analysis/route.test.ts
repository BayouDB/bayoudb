import { expect, test } from "bun:test";
import { POST, POSTUsing } from "./route";
import { ApplicationError } from "@/lib/errors/application-error";
import type { QueryKeyPrincipal } from "@/lib/db/access-control";
const principal: QueryKeyPrincipal = { tenantId: "default", kind: "query_key", subject: "test", permission: "queries:read", namespaceAccess: { kind: "all" } };
const body = { namespaceId: "11111111-1111-4111-8111-111111111111", from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z",
  operation: { kind: "trend", output: "slope" },
  inputs: [{ slot: 0, definitionId: "22222222-2222-4222-8222-222222222222", version: { mode: "number", number: 1 }, aggregation: { kind: "sum" }, groupBy: [] }] };
const request = (text = JSON.stringify(body)) => new Request("http://localhost/api/query/v1/analysis", { method: "POST", body: text });
test("analysis authenticates first, enforces request bounds, and returns a private response", async () => {
  expect((await POST(request("not JSON"))).status).toBe(401);
  let calls = 0;
  const execute = async (): Promise<never> => { calls++; throw new Error("must not execute"); };
  expect((await POSTUsing(request(), { authorize: async () => { throw new ApplicationError("forbidden", "Permission required"); }, execute })).status).toBe(403);
  for (const text of ["bad JSON", JSON.stringify({ ...body, inputs: [] }), " ".repeat(65537)]) {
    expect((await POSTUsing(request(text), { authorize: async () => principal, execute })).status).toBe(400);
  }
  expect(calls).toBe(0);
  const response = await POSTUsing(request(), { authorize: async () => principal, execute: async parsed => ({ apiVersion: "v1", source: { kind: "analysis", namespaceId: parsed.namespaceId }, operation: parsed.operation, from: parsed.from, to: parsed.to, timeMode: "range", notices: [], series: [] }) });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});
