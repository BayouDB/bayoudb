import { expect, test } from "bun:test";

import { ApplicationError } from "@/lib/errors/application-error";
import type { QueryCatalogItem, QueryDerivedVersionMetadata } from "@/lib/query/metadata";
import type { ResolvedMetricVersion } from "@/lib/query/types";
import { GETUsing } from "./route";

const principal = { subject: "query-test", capabilities: ["queries:read"] as const, expiresAt: new Date(8640000000000000) };
const DEFINITION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
const VERSION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987b";

test("metadata authenticates and validates the source before Postgres access", async () => {
  let resolutions = 0;
  const listVersions = async () => { resolutions += 1; return []; };
  const list = async () => [];

  const denied = await GETUsing(new Request("http://localhost/api/query/v1/metadata?kind=metric&definitionId=nope"), {
    authorize: async () => { throw new ApplicationError("forbidden", "Capability required"); },
    list,
    listVersions,
  });
  expect(denied.status).toBe(403);
  expect(resolutions).toBe(0);

  for (const search of [
    "?kind=metric&definitionId=nope",
    // Both parameters are required together: a UUID alone cannot say which
    // catalog it belongs to, so it is a caller mistake rather than a guess.
    `?definitionId=${DEFINITION_ID}`,
    "?kind=metric",
    `?kind=table&definitionId=${DEFINITION_ID}`,
  ]) {
    const malformed = await GETUsing(new Request(`http://localhost/api/query/v1/metadata${search}`), {
      authorize: async () => principal,
      list,
      listVersions,
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(resolutions).toBe(0);
});

test("explicit metric history returns safe version metadata under sourceVersionId", async () => {
  const versions: ResolvedMetricVersion[] = [{
    definitionId: DEFINITION_ID,
    sourceVersionId: VERSION_ID,
    version: 1,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [],
  }];
  const response = await GETUsing(new Request(`http://localhost/api/query/v1/metadata?kind=metric&definitionId=${DEFINITION_ID}`), {
    authorize: async () => principal,
    list: async () => [],
    listVersions: async (source) => {
      expect(source).toEqual({ kind: "metric", definitionId: DEFINITION_ID });
      return versions;
    },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ kind: "metric", definitionId: DEFINITION_ID, versions });
});

test("explicit derived history exposes discovery fields and no authoring internals", async () => {
  const versions: QueryDerivedVersionMetadata[] = [{
    sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987c",
    version: 2,
    status: "needs_review",
    minimumGranularitySeconds: 90,
    dimensions: [{ id: "dim-1", name: "region" }],
    outputUnit: "percent",
    formulaSummary: "100 × errors ÷ (errors + successes)",
    dependencyIssues: [{ slot: 1, alias: "successes", issue: "superseded" }],
  }];
  const response = await GETUsing(new Request(`http://localhost/api/query/v1/metadata?kind=derived_metric&definitionId=${DEFINITION_ID}`), {
    authorize: async () => principal,
    list: async () => [],
    listVersions: async (source) => {
      expect(source).toEqual({ kind: "derived_metric", definitionId: DEFINITION_ID });
      return versions;
    },
  });
  const body = await response.text();
  expect(response.status).toBe(200);
  expect(JSON.parse(body)).toEqual({ kind: "derived_metric", definitionId: DEFINITION_ID, versions });
  expect(body).not.toContain("formulaAst");
  expect(body).not.toContain("sourceMetricVersionId");
});

test("authenticated metadata lists both catalogs without a source", async () => {
  const definitions: QueryCatalogItem[] = [
    {
      kind: "metric",
      definitionId: DEFINITION_ID,
      name: "Login latency",
      description: "Observed login duration",
      currentVersion: 2,
      versions: [{
        definitionId: DEFINITION_ID,
        sourceVersionId: VERSION_ID,
        version: 2,
        valueType: "numeric",
        granularitySeconds: 30,
        labels: [{ name: "region", path: "context.region" }],
      }],
    },
    {
      kind: "derived_metric",
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987e",
      name: "Error share",
      description: null,
      currentVersion: 1,
      status: "current",
      minimumGranularitySeconds: 90,
      dimensions: [{ id: "dim-1", name: "region" }],
      outputUnit: "percent",
      formulaSummary: "100 × errors ÷ (errors + successes)",
      dependencyIssues: [],
    },
  ];
  let resolutions = 0;
  const response = await GETUsing(new Request("http://localhost/api/query/v1/metadata"), {
    authorize: async () => principal,
    list: async () => definitions,
    listVersions: async () => { resolutions += 1; return []; },
  });

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ definitions });
  expect(resolutions).toBe(0);
});
