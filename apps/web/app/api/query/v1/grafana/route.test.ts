import { expect, test } from "bun:test";
import { POST, POSTUsing } from "./route";
import { ApplicationError } from "@/lib/errors/application-error";
import type { QueryKeyPrincipal } from "@/lib/db/access-control";
const principal: QueryKeyPrincipal = { tenantId: "default", kind: "query_key", subject: "test", permission: "queries:read", namespaceAccess: { kind: "all" } };
const body = { query: { refId: "A", namespaceId: "11111111-1111-4111-8111-111111111111", definitionId: "22222222-2222-4222-8222-222222222222", aggregations: [{ kind: "avg" }] }, from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z" };
const request = (text = JSON.stringify(body)) => new Request("http://localhost/api/query/v1/grafana", { method: "POST", body: text });
test("Grafana adapter authenticates before parsing and uses ordinary bounded query HTTP handling", async () => {
  expect((await POST(request("not json"))).status).toBe(401);
  let calls = 0;
  const execute = async () => { calls++; return { frames: [] }; };
  expect((await POSTUsing(request(), { authorize: async () => { throw new ApplicationError("unauthenticated", "Authentication required"); }, execute })).status).toBe(401);
  for (const text of ["not json", " ".repeat(65537), JSON.stringify({ ...body, query: {} })]) expect((await POSTUsing(request(text), { authorize: async () => principal, execute })).status).toBe(400);
  expect(calls).toBe(0);
  const ok = await POSTUsing(request(), { authorize: async () => principal, execute });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("private, no-store");
  expect(await ok.json()).toEqual({ frames: [] });
});
