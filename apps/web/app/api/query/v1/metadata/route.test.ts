import { expect, test } from "bun:test";

import { ApplicationError } from "@/lib/errors/application-error";
import { GETUsing } from "./route";

const principal = { subject: "query-test", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) };

test("metadata authenticates and validates UUID before Postgres access", async () => {
  let resolutions = 0;
  const resolve = async () => { resolutions += 1; return []; };

  const denied = await GETUsing(new Request("http://localhost/api/query/v1/metadata?definitionId=nope"), {
    authorize: async () => { throw new ApplicationError("forbidden", "Capability required"); },
    resolve,
  });
  expect(denied.status).toBe(403);
  expect(resolutions).toBe(0);

  const malformed = await GETUsing(new Request("http://localhost/api/query/v1/metadata?definitionId=nope"), {
    authorize: async () => principal,
    resolve,
  });
  expect(malformed.status).toBe(400);
  expect(malformed.headers.get("cache-control")).toBe("private, no-store");
  expect(resolutions).toBe(0);
});

test("authenticated metadata returns resolved versions privately", async () => {
  const definitionId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
  const versions = [{
    definitionId,
    metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
    version: 1,
    valueType: "numeric" as const,
    granularitySeconds: 30,
    labels: [],
  }];
  const response = await GETUsing(new Request(`http://localhost/api/query/v1/metadata?definitionId=${definitionId}`), {
    authorize: async () => principal,
    resolve: async (request) => {
      expect(request).toEqual({ definitionId, version: { mode: "all" } });
      return versions;
    },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ definitionId, versions });
});
