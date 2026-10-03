import { expect, test } from "bun:test";
import { POST, POSTUsing } from "./route";
import { ApplicationError } from "@/lib/errors/application-error";
import type { QueryKeyPrincipal } from "@/lib/db/access-control";

const principal: QueryKeyPrincipal = { tenantId: "default", kind: "query_key", subject: "test", permission: "queries:read", namespaceAccess: { kind: "all" } };
const body = {
  namespaceId: "11111111-1111-4111-8111-111111111111", from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z",
  inputs: [{ slot: 0, definitionId: "22222222-2222-4222-8222-222222222222", version: { mode: "number", number: 1 }, aggregation: { kind: "sum" }, groupBy: [] }],
  formulaAst: { kind: "input", slot: 0 },
};
const request = (text = JSON.stringify(body)) => new Request("http://localhost/api/query/v1/equation", { method: "POST", body: text });

test("the equation route needs only query permission and returns no stored identity", async () => {
  const response = await POSTUsing(request(), { authorize: async () => principal, execute: async (parsed) => ({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId: parsed.namespaceId }, from: parsed.from, to: parsed.to, bucketSeconds: 60, series: [] }) });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect((await response.json()).source).toEqual({ kind: "inline_equation", namespaceId: body.namespaceId });
});

test("authentication, malformed AST and the 64 KiB request budget stop equation execution", async () => {
  expect((await POST(request("not json"))).status).toBe(401);
  let calls = 0;
  const execute = async (): Promise<never> => { calls++; throw new Error("must not run"); };
  const denied = await POSTUsing(request(), { authorize: async () => { throw new ApplicationError("forbidden", "Permission required"); }, execute });
  expect(denied.status).toBe(403);
  for (const text of ["not json", JSON.stringify({ ...body, formulaAst: {} }), " ".repeat(64 * 1024 + 1)]) {
    expect((await POSTUsing(request(text), { authorize: async () => principal, execute })).status).toBe(400);
  }
  expect(calls).toBe(0);
});
