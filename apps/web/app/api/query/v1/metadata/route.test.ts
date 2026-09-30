import { expect, test } from "bun:test";

import { ApplicationError } from "@/lib/errors/application-error";
import type { QueryCatalogItem, QueryDerivedVersionMetadata } from "@/lib/query/metadata";
import type { ResolvedMetricVersion } from "@/lib/query/types";
import { GETUsing } from "./route";

import type { QueryKeyPrincipal } from "@/lib/db/access-control";
import type { QuerySource } from "@/lib/query/contract";

const principal: QueryKeyPrincipal = { tenantId: "default",
  kind: "query_key",
  subject: "query-key:test",
  permission: "queries:read",
  namespaceAccess: { kind: "all" },
};
const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09800";
const OTHER_NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09801";
const DEFINITION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
const VERSION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987b";
const namespace = { id: NAMESPACE_ID, name: "default", isDefault: true };

type MetadataDependencies = Parameters<typeof GETUsing>[1];

function dependencies(overrides: Partial<MetadataDependencies> = {}): MetadataDependencies {
  return {
    authorize: async (_request: Request): Promise<QueryKeyPrincipal> => principal,
    listNamespaces: async (_scope: "all" | ReadonlySet<string> = "all") => [namespace],
    getNamespace: async (_namespaceId: string, _options: { requireLive: boolean }) => namespace,
    list: async (_namespaceId: string) => [],
    listVersions: async (
      _namespaceId: string,
      _source: Pick<QuerySource, "kind" | "definitionId">,
    ) => [],
    ...overrides,
  };
}

test("metadata authenticates and rejects unknown or partial parameters before Postgres access", async () => {
  let storageCalls = 0;
  const storage = () => { storageCalls += 1; return Promise.resolve([]); };
  const denied = await GETUsing(new Request("http://localhost/api/query/v1/metadata?namespaceId=nope"), dependencies({
    authorize: async (_request: Request) => { throw new ApplicationError("forbidden", "Permission required"); },
    listNamespaces: storage,
    list: storage,
    listVersions: storage,
  }));
  expect(denied.status).toBe(403);

  for (const search of [
    "?unknown=value",
    "?kind=metric",
    `?definitionId=${DEFINITION_ID}`,
    `?namespaceId=${NAMESPACE_ID}&kind=metric`,
    `?namespaceId=${NAMESPACE_ID}&definitionId=${DEFINITION_ID}`,
    `?namespaceId=${NAMESPACE_ID}&kind=table&definitionId=${DEFINITION_ID}`,
    `?namespaceId=${NAMESPACE_ID}&kind=metric&definitionId=nope`,
    "?namespaceId=nope",
  ]) {
    const malformed = await GETUsing(new Request(`http://localhost/api/query/v1/metadata${search}`), dependencies({
      listNamespaces: storage,
      list: storage,
      listVersions: storage,
    }));
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(storageCalls).toBe(0);
});

test("the no-parameter envelope returns live namespace summaries only", async () => {
  const namespaces = [
    namespace,
    { id: OTHER_NAMESPACE_ID, name: "Team A", isDefault: false },
  ];
  const response = await GETUsing(new Request("http://localhost/api/query/v1/metadata"), dependencies({
    listNamespaces: async () => namespaces,
    list: async () => { throw new Error("catalog must wait for namespace selection"); },
  }));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ namespaces });
});

test("the namespace envelope returns that live namespace and its scoped catalog", async () => {
  const definitions: QueryCatalogItem[] = [{
    kind: "metric",
    namespaceId: NAMESPACE_ID,
    definitionId: DEFINITION_ID,
    name: "login_latency",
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
  }];
  const seen: unknown[] = [];
  const response = await GETUsing(new Request(`http://localhost/api/query/v1/metadata?namespaceId=${NAMESPACE_ID}`), dependencies({
    getNamespace: async (id, options) => {
      seen.push([id, options]);
      return namespace;
    },
    list: async (id) => {
      seen.push(id);
      return definitions;
    },
  }));
  expect(response.status).toBe(200);
  expect(seen).toEqual([[NAMESPACE_ID, { requireLive: true }], NAMESPACE_ID]);
  expect(await response.json()).toEqual({ namespace, definitions });
});

test("the explicit metric version envelope permits matching retired history", async () => {
  const versions: ResolvedMetricVersion[] = [{
    definitionId: DEFINITION_ID,
    sourceVersionId: VERSION_ID,
    version: 1,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [],
  }];
  const retired = { ...namespace, isDefault: false };
  const response = await GETUsing(new Request(
    `http://localhost/api/query/v1/metadata?namespaceId=${NAMESPACE_ID}&kind=metric&definitionId=${DEFINITION_ID}`,
  ), dependencies({
    getNamespace: async (_id, options) => {
      expect(options).toEqual({ requireLive: false });
      return retired;
    },
    listVersions: async (id, source) => {
      expect(id).toBe(NAMESPACE_ID);
      expect(source).toEqual({ kind: "metric", definitionId: DEFINITION_ID });
      return versions;
    },
  }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ namespace: retired, kind: "metric", definitionId: DEFINITION_ID, versions });
});

test("the explicit derived version envelope exposes discovery fields, not authoring internals", async () => {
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
  const response = await GETUsing(new Request(
    `http://localhost/api/query/v1/metadata?namespaceId=${NAMESPACE_ID}&kind=derived_metric&definitionId=${DEFINITION_ID}`,
  ), dependencies({ listVersions: async () => versions }));
  const body = await response.text();
  expect(response.status).toBe(200);
  expect(JSON.parse(body)).toEqual({ namespace, kind: "derived_metric", definitionId: DEFINITION_ID, versions });
  expect(body).not.toContain("formulaAst");
  expect(body).not.toContain("sourceMetricVersionId");
});

test("a definition paired with the wrong namespace is not found", async () => {
  const response = await GETUsing(new Request(
    `http://localhost/api/query/v1/metadata?namespaceId=${OTHER_NAMESPACE_ID}&kind=metric&definitionId=${DEFINITION_ID}`,
  ), dependencies({
    getNamespace: async () => ({ id: OTHER_NAMESPACE_ID, name: "Team A", isDefault: false }),
    listVersions: async () => {
      // Repository membership proof deliberately says nothing about where the
      // valid definition actually is; the route preserves that 404 boundary.
      throw new ApplicationError("not_found", "Metric not found");
    },
  }));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: { code: "not_found", message: "Metric not found" } });
});
