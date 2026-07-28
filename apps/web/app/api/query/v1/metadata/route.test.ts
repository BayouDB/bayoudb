import { expect, test } from "bun:test";

import { ApplicationError } from "@/lib/errors/application-error";
import { GETUsing } from "./route";

const principal = { subject: "query-test", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) };

test("metadata authenticates and validates UUID before Postgres access", async () => {
  let resolutions = 0;
  const resolve = async () => { resolutions += 1; return []; };
  const list = async () => [];


  const denied = await GETUsing(new Request("http://localhost/api/query/v1/metadata?definitionId=nope"), {
    authorize: async () => { throw new ApplicationError("forbidden", "Capability required"); },
    list,
    resolve,
  });
  expect(denied.status).toBe(403);
  expect(resolutions).toBe(0);

  const malformed = await GETUsing(new Request("http://localhost/api/query/v1/metadata?definitionId=nope"), {
    authorize: async () => principal,
    list,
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
    list: async () => [],
    resolve: async (request) => {
      expect(request).toEqual({ definitionId, version: { mode: "all" } });
      return versions;
    },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ definitionId, versions });
});

test("authenticated metadata lists the visual-query catalog without a definition UUID", async () => {
  const definitions = [{
    definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
    name: "Login latency",
    description: "Observed login duration",
    currentVersion: 2,
    versions: [{
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      version: 2,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      labels: [{ name: "region", path: "context.region" }],
    }],
  }];
  let resolutions = 0;
  const response = await GETUsing(new Request("http://localhost/api/query/v1/metadata"), {
    authorize: async () => principal,
    list: async () => definitions,
    resolve: async () => { resolutions += 1; return []; },
  });

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ definitions });
  expect(resolutions).toBe(0);
});
