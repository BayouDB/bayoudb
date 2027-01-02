import { describe, expect, mock, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parseGrafanaQuery, executeGrafanaQuery } from "../../web/lib/integrations/grafana-query";
import { parseQueryRequest } from "../../web/lib/query/contract";
import { parseChartEquationRequest, type ChartEquationResponse } from "../../web/lib/query/equation-contract";
import { parseAnalysisRequest, type AnalysisResponse } from "../../web/lib/query/analysis-contract";
import type { QueryResponse, Measurement } from "../../web/lib/query/types";
import type { LabelDiscoveryTarget } from "../src/datasource";
import { templateService } from "./template-service";
import { EditorSession } from "../src/session";
import type { BayouQuery } from "../src/types";

mock.module("@grafana/data", () => ({ DataSourceApi: class { constructor(_: unknown) {} }, CustomVariableSupport: class { getType() { return "custom"; } } }));
mock.module("../src/variable-editor", () => ({ VariableQueryEditor: () => null }));
mock.module("@grafana/runtime", () => ({ getTemplateSrv: () => ({ replace: (value: string) => value, getVariables: () => [] }), getBackendSrv: () => { throw new Error("test must inject the backend service"); } }));

import { buildApiRequest, buildDerivedApiRequest, isDerivedTarget, metadataProxyPath, queryProxyPath, targetAggregations } from "../src/contract";
import type { GrafanaFrame } from "../src/mapping";
import { responseToFrames, rankedFrames } from "../src/mapping";
import type { BayouApiRequest, BayouApiResponse, BayouApiSeries, BayouDefinitionMetadata, BayouNamespaceSummary, BayouSourceKind } from "../src/types";

const from = new Date("2027-01-15T08:00:00Z");
const to = new Date("2027-01-15T09:00:00Z");

/** Namespace UUIDs are discovered, never assumed; these stand in for discovery. */
const PLATFORM = "018f47a8-20cf-7af7-8f14-4fe57df0f001";
const TEAM_A = "018f47a8-20cf-7af7-8f14-4fe57df0f002";
const namespaces: BayouNamespaceSummary[] = [
  { id: PLATFORM, name: "default", isDefault: true },
  { id: TEAM_A, name: "team-a", isDefault: false },
];

function envelope(series: BayouApiSeries[], kind: BayouSourceKind = "metric", namespaceId = PLATFORM): BayouApiResponse {
  return {
    apiVersion: "v1",
    source: { namespaceId, kind, definitionId: "definition" },
    from: "2027-01-15T08:00:00Z",
    to: "2027-01-15T09:00:00Z",
    series,
  };
}

type Recorded = { url: string; method: string; data?: unknown };

/**
 * A backend that answers metadata with the namespace list and every POST with
 * an empty envelope, so a test can assert exactly which requests a batch made.
 */
function recordingBackend(options: { namespaces?: BayouNamespaceSummary[]; namespacesFail?: boolean; queryFailure?: unknown } = {}) {
  const requests: Recorded[] = [];
  return {
    requests,
    backend: {
      datasourceRequest: async <T>(request: Recorded): Promise<{ data: T }> => {
        requests.push(request);
        if (request.method === "GET") {
          if (options.namespacesFail) throw new Error("metadata unreachable");
          return { data: { namespaces: options.namespaces ?? namespaces } as T };
        }
        if (options.queryFailure !== undefined) throw options.queryFailure;
        return { data: (request.url.endsWith("/equation") ? { ...envelope([]), bucketSeconds: 60 } : envelope([])) as T };
      },
    },
  };
}

describe("BayouDB Grafana datasource", () => {
  test("range requests omit interval widths and produce numeric-only stat frames", async () => {
    const target = { refId: "A", namespaceId: PLATFORM, definitionId: "definition", timeMode: "range" as const, bucketSeconds: 300 };
    for (const request of [buildApiRequest(target, { kind: "avg", groupBy: ["region"] }, from, to), buildDerivedApiRequest(target, from, to)]) {
      expect(request.timeMode).toBe("range");
      expect(request).not.toHaveProperty("bucketSeconds");
    }
    const result = envelope([{ sourceVersionId: "version", version: 1, measurement: { kind: "aggregate", aggregation: "avg" }, labels: { region: "us" }, points: [{ bucket: from.toISOString(), value: 29.9 }] }]);
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, { datasourceRequest: async <T>(request: Recorded) => ({ data: (request.method === "GET" ? { namespaces } : result) as T }) });
    const frames = await datasource.query({ targets: [{ ...target, aggregations: [{ kind: "avg" }] }], range: { from: { toDate: () => from }, to: { toDate: () => to } } });
    expect(frames.data[0]!.length).toBe(1);
    expect(frames.data[0]!.fields).toEqual([{ name: "avg", type: "number", values: [29.9], labels: { region: "us" }, config: { displayName: "avg v1 region=us" } }]);
    expect(responseToFrames(envelope([]), "A", "range")).toEqual([]);
    expect(() => responseToFrames(envelope([{ ...result.series[0]!, points: [...result.series[0]!.points, ...result.series[0]!.points] }]), "A", "range")).toThrow("invalid range stat");
  });

  test("maps Grafana range and target controls onto the frozen Query API contract", () => {
    // The charted function owns the projection; the wire aggregation must not carry it.
    const request = buildApiRequest({
      refId: "A",
      namespaceId: PLATFORM,
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      version: { mode: "number", number: 2 },
      bucketSeconds: 300,
      aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }],
      filters: [{ label: "platform", op: "not_like", values: ["bot%"] }],
    }, { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }, from, to);
    expect(request).toEqual({
      // The namespace is proven before the definition is even resolved, so it is
      // top level; everything naming the source lives under `source`.
      namespaceId: PLATFORM,
      source: {
        kind: "metric",
        definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
        version: { mode: "number", number: 2 },
        aggregation: { kind: "percentiles", values: [0.5, 0.99] },
      },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      bucketSeconds: 300,
      groupBy: ["region"],
      filters: [{ label: "platform", op: "not_like", values: ["bot%"] }],
      seriesLimit: 1000,
      pointLimit: 50000,
    });
    expect(request).not.toHaveProperty("definitionId");
    expect(request).not.toHaveProperty("aggregation");
    expect(request).not.toHaveProperty("version");
    expect(request.source).not.toHaveProperty("namespaceId");
    expect(queryProxyPath("bayou uid/one")).toBe("/api/datasources/proxy/uid/bayou%20uid%2Fone/bayou/api/query/v1");
  });

  test("one helper builds all three metadata envelopes and encodes every parameter", () => {
    expect(metadataProxyPath("bayou uid")).toBe("/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1/metadata");
    expect(metadataProxyPath("bayou", { namespaceId: PLATFORM }))
      .toBe(`/api/datasources/proxy/uid/bayou/bayou/api/query/v1/metadata?namespaceId=${PLATFORM}`);
    expect(metadataProxyPath("bayou", { namespaceId: PLATFORM, kind: "derived_metric", definitionId: "d1" }))
      .toBe(`/api/datasources/proxy/uid/bayou/bayou/api/query/v1/metadata?namespaceId=${PLATFORM}&kind=derived_metric&definitionId=d1`);
    // An undefined parameter is absent rather than serialized as "undefined",
    // because a partial combination is a 400 upstream.
    expect(metadataProxyPath("bayou", { namespaceId: undefined })).toBe("/api/datasources/proxy/uid/bayou/bayou/api/query/v1/metadata");
    expect(metadataProxyPath("bayou", { namespaceId: "a b&c=d" }))
      .toBe("/api/datasources/proxy/uid/bayou/bayou/api/query/v1/metadata?namespaceId=a%20b%26c%3Dd");
  });

  test("a request is refused by refId when the target names no namespace or no definition", () => {
    // Nothing infers a namespace from a bare definition UUID: which namespace
    // owns it is exactly what the request has to prove.
    expect(() => buildApiRequest({ refId: "A", definitionId: "definition" }, { kind: "sum" }, from, to))
      .toThrow("A: namespace UUID is required");
    expect(() => buildDerivedApiRequest({ refId: "D", sourceKind: "derived_metric", definitionId: "definition" }, from, to))
      .toThrow("D: namespace UUID is required");
    expect(() => buildApiRequest({ refId: "A", namespaceId: PLATFORM }, { kind: "sum" }, from, to))
      .toThrow("A: definition UUID is required");
    expect(() => buildDerivedApiRequest({ refId: "D", sourceKind: "derived_metric", namespaceId: PLATFORM }, from, to))
      .toThrow("D: definition UUID is required");
  });

  test("a derived target names its source and never an aggregation of its own", () => {
    const request = buildDerivedApiRequest({
      refId: "A",
      namespaceId: TEAM_A,
      sourceKind: "derived_metric",
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0cccc",
      version: { mode: "number", number: 2 },
      bucketSeconds: 300,
      // A stale base-metric selection is ignored rather than sent: the API
      // rejects a caller aggregation on a derived source.
      aggregations: [{ kind: "sum" }],
      groupBy: ["region"],
      filters: [{ label: "region", op: "in", values: ["eu"] }],
    }, from, to, true);
    expect(request).toEqual({
      namespaceId: TEAM_A,
      source: {
        kind: "derived_metric",
        definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0cccc",
        version: { mode: "number", number: 2 },
      },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      bucketSeconds: 300,
      groupBy: ["region"],
      filters: [{ label: "region", op: "in", values: ["eu"] }],
      seriesLimit: 1000,
      pointLimit: 50000,
      excludeInProgress: true,
    });
    expect(request.source).not.toHaveProperty("aggregation");

    // `all` has no derived meaning — versions can change formula and dimensions
    // outright — so a target carrying one resolves as the current version rather
    // than sending a mode the API refuses.
    const stray = buildDerivedApiRequest({
      refId: "A",
      namespaceId: TEAM_A,
      sourceKind: "derived_metric",
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0cccc",
      version: { mode: "all" },
    }, from, to);
    expect(stray.source.version).toEqual({ mode: "current" });
    expect(stray.groupBy).toEqual([]);
    expect(stray.excludeInProgress).toBeUndefined();
  });

  test("an unfinished filter row never reaches the API and never blanks the panel", () => {
    const target = {
      refId: "A",
      namespaceId: PLATFORM,
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      filters: [
        { label: "platform", op: "in" as const, values: [] },
        { label: "region", op: "in" as const, values: ["us", "eu"] },
      ],
    };
    expect(buildApiRequest(target, { kind: "sum" }, from, to).filters).toEqual([{ label: "region", op: "in", values: ["us", "eu"] }]);
    expect(buildDerivedApiRequest({ ...target, sourceKind: "derived_metric" }, from, to).filters)
      .toEqual([{ label: "region", op: "in", values: ["us", "eu"] }]);
  });

  test("excludeInProgress is omitted by default and set only when requested", () => {
    const target = { refId: "A", namespaceId: PLATFORM, definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a" };
    expect(buildApiRequest(target, { kind: "sum" }, from, to).excludeInProgress).toBeUndefined();
    expect(buildApiRequest(target, { kind: "sum" }, from, to, true).excludeInProgress).toBe(true);
  });

  test("a target charts exactly the functions it selects, and a derived target selects none", () => {
    expect(targetAggregations({ refId: "A" })).toEqual([]);
    expect(targetAggregations({ refId: "A", aggregations: [] })).toEqual([]);
    // An unfinished percentile function holds no percentile to chart, so it is
    // not a selection either.
    expect(targetAggregations({ refId: "A", aggregations: [{ kind: "percentiles", values: [] }] })).toEqual([]);
    expect(targetAggregations({ refId: "A", aggregations: [{ kind: "max", groupBy: ["region"] }, { kind: "percentiles", values: [0.9] }] }))
      .toEqual([{ kind: "max", groupBy: ["region"] }, { kind: "percentiles", values: [0.9] }]);

    // A derived source publishes its aggregates, so a stale selection charts
    // nothing extra rather than fanning out into requests the API refuses.
    expect(isDerivedTarget({ sourceKind: "derived_metric" })).toBe(true);
    expect(isDerivedTarget({})).toBe(false);
    expect(targetAggregations({ refId: "A", sourceKind: "derived_metric", aggregations: [{ kind: "sum" }, { kind: "percentiles", values: [0.9] }] })).toEqual([]);
  });

  test("maps scalar series to Grafana time fields with labels", () => {
    const frames = responseToFrames(envelope([{
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      version: 1,
      measurement: { kind: "aggregate", aggregation: "sum" },
      labels: { region: "us" },
      points: [{ bucket: "2027-01-15T08:00:00Z", value: 10 }, { bucket: "2027-01-15T08:05:00Z", value: 20 }],
    }]), "A");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ name: "sum v1 region=us", refId: "A", length: 2 });
    // The pinned displayName is what Grafana renders; without it the legend reads "sum v1 region=us sum us".
    expect(frames[0]?.fields[1]).toEqual({
      name: "sum",
      type: "number",
      values: [10, 20],
      config: { displayName: "sum v1 region=us" },
      labels: { region: "us" },
    });
  });

  test("one scalar series per percentile level arrives already unpacked", () => {
    const frames = responseToFrames(envelope([0.5, 0.99, 0.999].map((level, index) => ({
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      version: 3,
      measurement: { kind: "percentile" as const, level },
      labels: {},
      points: [{ bucket: "2027-01-15T08:00:00Z", value: [50, 99, 100][index]! }],
    }))), "B");
    expect(frames.map(({ name }) => name)).toEqual(["p50 v3 global", "p99 v3 global", "p99.9 v3 global"]);
    expect(frames.map(({ fields }) => fields[1]?.values)).toEqual([[50], [99], [100]]);
  });

  test("a derived series charts one value field that names no aggregation", () => {
    const frames = responseToFrames(envelope([{
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0dddd",
      version: 2,
      measurement: { kind: "derived" },
      labels: { region: "eu" },
      points: [{ bucket: "2027-01-15T08:00:00Z", value: 4.5 }],
    }], "derived_metric"), "C");
    expect(frames).toHaveLength(1);
    expect(frames[0]?.fields).toHaveLength(2);
    // Calling the field `sum` would name an aggregate the caller never chose.
    expect(frames[0]?.fields[1]).toEqual({
      name: "value",
      type: "number",
      values: [4.5],
      config: { displayName: "value v2 region=eu" },
      labels: { region: "eu" },
    });
    for (const rendered of [frames[0]!.name, frames[0]!.fields[1]!.name, frames[0]!.fields[1]!.config.displayName!]) {
      expect(rendered).not.toMatch(/sum|avg|count|p\d/);
    }
  });

  test("rejects malformed upstream points instead of charting them", () => {
    expect(() => responseToFrames(envelope([{
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      version: 1,
      measurement: { kind: "aggregate", aggregation: "sum" },
      labels: {},
      points: [{ bucket: "bad", value: 1 }],
    }]), "A")).toThrow("non-finite");
    // A derived point is held to the same bar: one bad value fails the frame.
    expect(() => responseToFrames(envelope([{
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0dddd",
      version: 1,
      measurement: { kind: "derived" },
      labels: {},
      points: [{ bucket: "2027-01-15T08:00:00Z", value: Number.POSITIVE_INFINITY }],
    }], "derived_metric"), "A")).toThrow("non-finite");
  });

  test("one base target fans out per selected function and one derived target does not fan out at all", async () => {
    const requests: Array<{ url: string; method: string; data: BayouApiRequest }> = [];
    const scalar = envelope([{
      sourceVersionId: "metric-version", version: 1, measurement: { kind: "aggregate", aggregation: "sum" }, labels: {},
      points: [{ bucket: "2027-01-15T08:00:00Z", value: 10 }],
    }]);
    const backend = {
      datasourceRequest: async <T>(request: { url: string; method: string; data: BayouApiRequest }): Promise<{ data: T }> => {
        if (request.method === "GET") return { data: { namespaces } as T };
        requests.push(request);
        const { source } = request.data;
        if (source.kind === "derived_metric") {
          return { data: envelope([{
            sourceVersionId: "derived-version", version: 2, measurement: { kind: "derived" }, labels: {},
            points: [{ bucket: "2027-01-15T08:00:00Z", value: 4 }],
          }], "derived_metric") as T };
        }
        if (source.aggregation.kind === "percentiles") {
          return { data: envelope(source.aggregation.values.map((level) => ({
            sourceVersionId: "metric-version", version: 1, measurement: { kind: "percentile" as const, level }, labels: {},
            points: [{ bucket: "2027-01-15T08:00:00Z", value: level * 10 }],
          }))) as T };
        }
        return { data: { ...scalar, series: scalar.series.map((series) => ({ ...series, measurement: { kind: "aggregate" as const, aggregation: source.aggregation.kind } })) } as T };
      },
    };
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou uid", jsonData: {} }, backend);
    const result = await datasource.query({
      targets: [
        { refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "count" }, { kind: "sum", groupBy: ["region"] }, { kind: "last", groupBy: ["region"] }, { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region", "platform"] }] },
        { refId: "hidden", namespaceId: PLATFORM, definitionId: "definition", hide: true },
        // A target that selects no function issues no request at all.
        { refId: "empty", namespaceId: PLATFORM, definitionId: "definition", aggregations: [] },
        { refId: "unbuilt", namespaceId: PLATFORM },
      ],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests).toHaveLength(4);
    expect(requests.map(({ data }) => data.source.kind === "metric" ? data.source.aggregation.kind : "derived")).toEqual(["count", "sum", "last", "percentiles"]);
    // Every request carries the target's namespace; none of them assumes one.
    expect(requests.every(({ data }) => data.namespaceId === PLATFORM)).toBe(true);
    // Each function is charted at its own projection, so one panel can hold a
    // global count beside a per-region sum.
    expect(requests.map(({ data }) => data.groupBy)).toEqual([[], ["region"], ["region"], ["region", "platform"]]);
    expect(requests[0]).toMatchObject({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1", method: "POST" });
    // `query` returns Grafana's opaque frame list; the datasource builds them with responseToFrames.
    const frames = result.data as GrafanaFrame[];
    // A new scalar kind needs no rendering work: `functionLabel` reads any of
    // them as `kind(keys)` and the frame name leads with the function.
    expect(frames.map(({ name }) => name)).toEqual(["count v1 global", "sum v1 global", "last v1 global", "p50 v1 global", "p99 v1 global"]);
    expect(new Set(frames.map(({ refId }) => refId))).toEqual(new Set(["A"]));
    expect(result.error).toBeUndefined();

    // Two selected functions on one base target are exactly two requests; a
    // derived target is exactly one however much stale selection it carries.
    requests.length = 0;
    await datasource.query({
      targets: [{ refId: "M", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }, { kind: "avg" }] }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests).toHaveLength(2);

    requests.length = 0;
    const derivedFrames = await datasource.query({
      targets: [{
        refId: "D",
        namespaceId: TEAM_A,
        sourceKind: "derived_metric",
        definitionId: "derived-definition",
        groupBy: ["region"],
        aggregations: [{ kind: "sum" }, { kind: "avg" }],
      }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.data.namespaceId).toBe(TEAM_A);
    expect(requests[0]!.data.source).toEqual({ kind: "derived_metric", definitionId: "derived-definition", version: { mode: "current" } });
    expect(requests[0]!.data.groupBy).toEqual(["region"]);
    expect((derivedFrames.data as GrafanaFrame[]).map(({ name }) => name)).toEqual(["value v2 global"]);
  });

  test("a batch with nothing configured to run makes no backend call at all", async () => {
    const { requests, backend } = recordingBackend();
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    const result = await datasource.query({
      targets: [
        { refId: "hidden", namespaceId: PLATFORM, definitionId: "definition", hide: true },
        // A freshly placed target.
        { refId: "blank" },
        // A namespace with nothing chosen in it yet.
        { refId: "scoped", namespaceId: PLATFORM },
        // A target that predates namespaces: invalid, never inferred, never run.
        { refId: "unscoped", definitionId: "definition", aggregations: [{ kind: "sum" }] },
      ],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    // Not even namespace discovery: a panel of placeholders costs nothing.
    expect(requests).toEqual([]);
    expect(result).toEqual({ data: [] });
  });

  test.each(["inline_equation", "analysis"] as const)("changing the namespace of a %s runs the panel without submitting the cleared chart", async sourceKind => {
    const { requests, backend } = recordingBackend();
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    const otherTarget: BayouQuery = { refId: "B", namespaceId: PLATFORM, definitionId: PLATFORM, aggregations: [{ kind: "sum" }] };
    const inputs = [{ slot: 0, definitionId: PLATFORM, version: 2, aggregation: { kind: "sum" as const }, groupBy: [], filters: [] }];
    const target: BayouQuery = { refId: "A", namespaceId: PLATFORM, sourceKind, ...(sourceKind === "analysis"
      ? { analysis: { operation: { kind: "trend", output: "line" }, inputs } }
      : { equation: { expression: "A * 2", inputs } }) };
    const range = { from: { toDate: () => from }, to: { toDate: () => to } };
    const commits: Array<{ next: BayouQuery; run: boolean }> = [];
    const session = new EditorSession({
      datasource: { getNamespaces: async () => namespaces, getQueryDefinitions: async () => [], getLabelValues: async () => [] },
      query: () => target, range: () => ({ from, to }), changed: () => {}, commit: (next, run) => commits.push({ next, run }),
    });
    await session.start();
    session.selectNamespace(TEAM_A);
    expect(commits).toEqual([{ next: session.query(), run: true }]);
    const cleared = session.query();
    expect(cleared).toMatchObject({ namespaceId: TEAM_A, sourceKind });
    expect((cleared.equation ?? cleared.analysis)!.inputs).toStrictEqual([{ slot: 0, aggregation: { kind: "sum" }, groupBy: [], filters: [] }]);

    await expect(datasource.query({ targets: [cleared], range })).resolves.toEqual({ data: [] });
    expect(requests).toEqual([]);
    await expect(datasource.query({ targets: [cleared, otherTarget], range })).resolves.toEqual({ data: [] });
    expect(requests.map(({ method }) => method)).toEqual(["GET", "POST"]);
    expect(requests[1]!.data).toMatchObject({ namespaceId: PLATFORM, source: { kind: "metric", definitionId: PLATFORM } });
  });

  test("a stale namespace is named in the batch error and never reaches the Query API", async () => {
    const { requests, backend } = recordingBackend();
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    const deleted = "018f47a8-20cf-7af7-8f14-4fe57df0dead";
    const result = await datasource.query({
      targets: [
        { refId: "Z", namespaceId: deleted, definitionId: "definition", aggregations: [{ kind: "sum" }] },
        { refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }] },
        { refId: "B", namespaceId: deleted, sourceKind: "derived_metric", definitionId: "derived-definition" },
      ],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    // One namespace list for the whole batch, then only the live target's POST.
    expect(requests.filter(({ method }) => method === "GET")).toHaveLength(1);
    const posts = requests.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(1);
    expect((posts[0]!.data as BayouApiRequest).namespaceId).toBe(PLATFORM);
    // Sorted refIds, so the message does not reshuffle with target order.
    expect(result.error).toEqual({ message: "Saved namespace is unavailable for target(s): B, Z" });
    // The valid target still charts: one stale namespace does not blank a panel.
    expect(result.data).toHaveLength(0);
  });

  test("surfaces an upstream query failure as a Grafana-safe message", async () => {
    const { backend } = recordingBackend({
      queryFailure: { code: "not_found", message: "Definition does not belong to this namespace" },
    });
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);

    await expect(datasource.query({
      targets: [{ refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }] }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    })).resolves.toEqual({
      data: [],
      error: { message: "Definition does not belong to this namespace" },
    });
  });

  test("a namespace-list failure fails the batch before any query POST", async () => {
    const { requests, backend } = recordingBackend({ namespacesFail: true });
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    await expect(datasource.query({
      targets: [{ refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }] }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    })).rejects.toThrow("metadata unreachable");
    // Discovery failing is never an excuse to run unscoped.
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
  });

  test("excludeInProgress datasource option propagates to every query request", async () => {
    const { requests, backend } = recordingBackend();
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: { excludeInProgress: true } }, backend);
    await datasource.query({
      targets: [
        { refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }] },
        { refId: "D", namespaceId: TEAM_A, sourceKind: "derived_metric", definitionId: "derived-definition" },
      ],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    const posts = requests.filter(({ method }) => method === "POST").map(({ data }) => data as BayouApiRequest);
    expect(posts.map(({ excludeInProgress }) => excludeInProgress)).toEqual([true, true]);
    expect(posts.map(({ namespaceId }) => namespaceId)).toEqual([PLATFORM, TEAM_A]);

    requests.length = 0;
    const off = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    await off.query({
      targets: [{ refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }] }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect((requests.at(-1)!.data as BayouApiRequest).excludeInProgress).toBeUndefined();
  });

  test("discovers namespaces, one namespace's catalog, and label values through the authenticated proxy", async () => {
    const requests: Recorded[] = [];
    const definitions = [{
      kind: "metric" as const,
      namespaceId: PLATFORM,
      definitionId: "definition",
      name: "login_latency",
      description: null,
      currentVersion: 1,
      versions: [{
        definitionId: "definition",
        sourceVersionId: "metric-version",
        version: 1,
        valueType: "numeric" as const,
        granularitySeconds: 30,
        labels: [{ name: "region", path: "context.region" }],
      }],
    }, {
      kind: "derived_metric" as const,
      namespaceId: PLATFORM,
      definitionId: "derived-definition",
      name: "checkout_error_share",
      description: null,
      currentVersion: 2,
      status: "current" as const,
      minimumGranularitySeconds: 60,
      dimensions: [{ id: "018f47a8-20cf-7af7-8f14-4fe57df0e001", name: "region" }],
      outputUnit: "%",
      formulaSummary: "100 * errors / (successes + errors)",
      dependencyIssues: [],
    }];
    const discovered = (kind: BayouSourceKind) => envelope(
      ["us-west", "eu-west"].map((region) => ({
        sourceVersionId: "version", version: 1,
        measurement: kind === "derived_metric" ? { kind: "derived" as const } : { kind: "aggregate" as const, aggregation: "count" },
        labels: { region }, points: [],
      })),
      kind,
    );
    const backend = {
      datasourceRequest: async <T>(request: Recorded): Promise<{ data: T }> => {
        requests.push(request);
        if (request.method === "GET") {
          return request.url.includes("namespaceId=")
            ? { data: { namespace: namespaces[0], definitions } as T }
            : { data: { namespaces } as T };
        }
        return { data: discovered((request.data as BayouApiRequest).source.kind) as T };
      },
    };
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou uid", jsonData: {} }, backend);

    expect(await datasource.getNamespaces()).toEqual(namespaces);
    expect(await datasource.getQueryDefinitions(PLATFORM)).toEqual(definitions);
    expect(await datasource.getLabelValues(
      { refId: "A", namespaceId: PLATFORM, definitionId: "definition", version: { mode: "current" }, filters: [{ label: "region", op: "in", values: [] }] },
      "region",
      "numeric",
      from,
      to,
    )).toEqual(["eu-west", "us-west"]);
    expect(requests[0]).toEqual({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1/metadata", method: "GET" });
    expect(requests[1]).toEqual({ url: `/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1/metadata?namespaceId=${PLATFORM}`, method: "GET" });
    expect(requests[2]).toMatchObject({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1", method: "POST" });
    expect(requests[2]!.data).toMatchObject({
      namespaceId: PLATFORM,
      source: { kind: "metric", definitionId: "definition", aggregation: { kind: "count" } },
      timeMode: "range",
      groupBy: ["region"],
      filters: [],
    });

    // A derived filter discovers its values through the derived query itself,
    // grouped by the one dimension being edited: there is no aggregation to ask
    // for, and the dimension's own filter must not hide the rest of its values.
    expect(await datasource.getLabelValues(
      { refId: "D", namespaceId: TEAM_A, sourceKind: "derived_metric", definitionId: "derived-definition", groupBy: [], filters: [{ label: "region", op: "in", values: ["eu-west"] }] },
      "region",
      "numeric",
      from,
      to,
    )).toEqual(["eu-west", "us-west"]);
    expect(requests[3]!.data).toEqual({
      namespaceId: TEAM_A,
      source: { kind: "derived_metric", definitionId: "derived-definition", version: { mode: "current" } },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      timeMode: "range",
      groupBy: ["region"],
      filters: [],
      seriesLimit: 1000,
      pointLimit: 50000,
    });
  });

  test("health is a namespace-list request, so Save & test never assumes a metric exists", async () => {
    const { BayouDataSource } = await import("../src/datasource");
    let fail = false;
    const requests: Recorded[] = [];
    const backend = {
      datasourceRequest: async <T>(request: Recorded): Promise<{ data: T }> => {
        requests.push(request);
        if (fail) throw new Error("upstream credential detail");
        return { data: { namespaces: [] } as T };
      },
    };
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    // An empty but readable namespace list is a healthy datasource.
    expect(await datasource.testDatasource()).toEqual({ status: "success", message: "BayouDB Query API is reachable and the machine credential is authorized." });
    fail = true;
    expect(await datasource.testDatasource()).toEqual({ status: "error", message: "BayouDB metadata discovery failed. Check the API origin and query key." });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({ url: "/api/datasources/proxy/uid/bayou/bayou/api/query/v1/metadata", method: "GET" });
  });
});

test("an inline equation makes one proxy call and invalid text never executes a previous formula", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const { backend, requests } = recordingBackend();
  const datasource = new BayouDataSource({ uid: "test", jsonData: { excludeInProgress: true } }, backend);
  const target = { refId: "A", namespaceId: PLATFORM, sourceKind: "inline_equation" as const, equation: {
    expression: "A * 100", inputs: [{ slot: 0, definitionId: "definition", version: 1, aggregation: { kind: "sum" as const }, filters: [], groupBy: [] }],
  } };
  const range = { from: { toDate: () => from }, to: { toDate: () => to } };
  expect((await datasource.query({ targets: [target], range })).error).toBeUndefined();
  const posts = requests.filter((request) => request.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url).toEndWith("/api/query/v1/equation");
  expect(posts[0]!.data).toMatchObject({ excludeInProgress: true, inputs: [{ slot: 0, version: { mode: "number", number: 1 } }] });
  requests.length = 0;
  const invalid = await datasource.query({ targets: [{ ...target, equation: { ...target.equation, expression: "A /" } }], range });
  expect(invalid.data).toEqual([]);
  expect(invalid.error?.message).toContain("expected");
  expect(requests.filter((request) => request.method === "POST")).toHaveLength(0);
});


test("Query API equation validation details reach the Grafana error message", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const { backend } = recordingBackend({ queryFailure: { data: { error: { message: "Request validation failed", fields: { inputs: ["B: region is not declared by the selected metric version"] } } } } });
  const result = await new BayouDataSource({ uid: "test", jsonData: {} }, backend).query({
    targets: [{ refId: "A", namespaceId: PLATFORM, definitionId: "definition", aggregations: [{ kind: "sum" }] }],
    range: { from: { toDate: () => from }, to: { toDate: () => to } },
  });
  expect(result.error?.message).toBe("B: region is not declared by the selected metric version");
});

test("panel substitutions run before namespace validation and use repeated-panel scope", async () => {
  const { templateService } = await import("./template-service");
  const { BayouDataSource } = await import("../src/datasource");
  const { backend, requests } = recordingBackend();
  const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, backend,
    templateService({ namespace: PLATFORM.toUpperCase(), metric: "definition", region: ["us", "eu"] }));
  const target = { refId: "A", namespaceId: "$namespace", definitionId: "$metric", aggregations: [{ kind: "sum" as const }],
    filters: [{ label: "region", op: "in" as const, values: ["$region"] }] };
  const range = { from: { toDate: () => from }, to: { toDate: () => to } };
  expect((await datasource.query({ targets: [target], range, scopedVars: { region: { value: "us,east" } } })).error).toBeUndefined();
  expect(requests[1]!.data).toMatchObject({ namespaceId: PLATFORM, source: { definitionId: "definition" }, filters: [{ label: "region", op: "in", values: ["us,east"] }] });
  expect(target.namespaceId).toBe("$namespace");
  requests.length = 0;
  expect((await datasource.query({ targets: [{ ...target, namespaceId: "$region" }], range })).error?.message).toContain("more than 1");
  expect(requests).toEqual([]);
  expect((await datasource.query({ targets: [{ ...target, hide: true, namespaceId: "$unknown" }], range })).data).toEqual([]);
});

test("query variables return named IDs, labels, and time-scoped values filtered by parent variables", async () => {
  const { templateService } = await import("./template-service");
  const { BayouDataSource } = await import("../src/datasource");
  const requests: Recorded[] = [];
  const definitions = [
    { kind: "metric", definitionId: "metric-id", name: "Latency", currentVersion: 3, versions: [
      { version: 1, valueType: "numeric", labels: [{ name: "legacy" }] },
      { version: 3, valueType: "string", labels: [{ name: "region" }, { name: "host" }] },
    ] },
    { kind: "derived_metric", definitionId: TEAM_A, name: "Ratio", currentVersion: 4, dimensions: [{ name: "region" }], analysis: { timeMode: "series" } },
  ];
  const service = templateService({ namespace: PLATFORM, metric: "metric-id", region: ["us,east", "eu"], host: [] });
  const datasource = new BayouDataSource({ uid: "variables", jsonData: {} }, { datasourceRequest: async <T>(request: Recorded) => {
    requests.push(request);
    if (request.method === "GET") return { data: (request.url.includes("namespaceId=") ? { definitions } : { namespaces }) as T };
    return { data: envelope(["z", "a", "z"].map((host) => ({ sourceVersionId: "v", version: 1, measurement: { kind: "aggregate", aggregation: "count" }, labels: { host, region: host }, points: [] }))) as T };
  } }, service);
  const query = { refId: "variable", namespaceId: "$namespace", definitionId: "$metric" };
  expect(await datasource.metricFindQuery({ ...query, queryType: "namespaces" })).toEqual(namespaces.map(({ id, name }) => ({ text: name, value: id })));
  expect(await datasource.metricFindQuery({ ...query, queryType: "metrics" })).toEqual([{ text: "Latency", value: "metric-id" }]);
  expect(await datasource.metricFindQuery({ ...query, queryType: "derived_metrics" })).toEqual([{ text: "Ratio", value: TEAM_A }]);
  expect(await datasource.metricFindQuery({ ...query, queryType: "labels" })).toEqual([{ text: "region", value: "region" }, { text: "host", value: "host" }]);
  expect(await datasource.metricFindQuery({ ...query, queryType: "label_values", label: "host", filters: [{ label: "region", op: "in", values: ["$region"] }] },
    { range: { from: { toDate: () => from }, to: { toDate: () => to } } })).toEqual([{ text: "a", value: "a" }, { text: "z", value: "z" }]);
  expect(requests.at(-1)!.data).toMatchObject({ namespaceId: PLATFORM, timeMode: "range", from: from.toISOString(), to: to.toISOString(),
    source: { definitionId: "metric-id", version: { mode: "number", number: 3 }, aggregation: { kind: "approx_distinct" } },
    groupBy: ["host"], filters: [{ label: "region", op: "in", values: ["us,east", "eu"] }] });
  expect(await datasource.metricFindQuery({ ...query, queryType: "labels", definitionId: TEAM_A, sourceKind: "derived_metric" })).toEqual([{ text: "region", value: "region" }]);
  await datasource.metricFindQuery({ ...query, queryType: "label_values", definitionId: TEAM_A, sourceKind: "derived_metric", label: "region",
    filters: [{ label: "region", op: "not_in", values: ["eu"] }] }, { range: { from: { toDate: () => from }, to: { toDate: () => to } } });
  expect(requests.at(-1)!.data).toMatchObject({ source: { kind: "derived_metric", version: { mode: "number", number: 4 } },
    filters: [{ label: "region", op: "not_in", values: ["eu"] }] });
  expect(parseQueryRequest(requests.at(-1)!.data).timeMode).toBe("series");
  expect((requests.at(-1)!.data as BayouApiRequest).source).not.toHaveProperty("aggregation");
  const result = await new Promise((resolve, reject) => datasource.variables.query({ targets: [{ ...query, queryType: "labels" }] }).subscribe({ next: resolve, error: reject }));
  expect(result).toEqual({ data: [{ text: "region", value: "region" }, { text: "host", value: "host" }] });
  await expect(datasource.metricFindQuery({ ...query, queryType: "label_values", label: "host" })).rejects.toThrow("time range");
  await expect(datasource.metricFindQuery({ ...query, queryType: "labels", definitionId: "missing" })).rejects.toThrow("unavailable");
  await datasource.getLabelValues({ refId: "A", namespaceId: PLATFORM, definitionId: "metric-id", filters: [{ label: "host", op: "in", values: ["$host"] }] }, "host", "numeric", from, to);
  expect(requests.at(-1)!.data).toMatchObject({ filters: [] });
});

test("getLabelValues skips unfinished variable labels and the edited predicate, retaining other filters", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const { backend, requests } = recordingBackend();
  const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, backend,
    templateService({ edited: "region", labels: ["region", "host"], other: "platform", platforms: ["desktop", "mobile"] }));
  expect(await datasource.getLabelValues({ refId: "A", namespaceId: PLATFORM, definitionId: "definition", filters: [
    { label: "$missing", op: "in", values: [] },
    { label: "$labels", op: "in", values: [] },
    { label: "$edited", op: "in", values: ["$unused"] },
    { label: "$other", op: "in", values: ["$platforms"] },
    { label: "host", op: "not_in", values: ["test"] },
  ] }, "region", "numeric", from, to)).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.data).toMatchObject({ groupBy: ["region"], filters: [
    { label: "platform", op: "in", values: ["desktop", "mobile"] },
    { label: "host", op: "not_in", values: ["test"] },
  ] });
});

test("invalid granularity stops panel requests while label suggestions remain available", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const { templateService } = await import("./template-service");
  const recorded = recordingBackend();
  const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, recorded.backend, templateService({ granularity: "0s" }));
  const target = { refId: "A", namespaceId: PLATFORM, definitionId: "definition", bucketSeconds: "$granularity", aggregations: [{ kind: "avg" as const }] };
  const result = await datasource.query({ targets: [target], range: { from: { toDate: () => from }, to: { toDate: () => to } } });
  expect(result.error?.message).toContain("Granularity must be");
  expect(recorded.requests).toEqual([]);
  expect(await datasource.getLabelValues({ ...target, bucketSeconds: "$unknown" }, "region", "numeric", from, to)).toEqual([]);
  expect(recorded.requests[0]!.data).toMatchObject({ timeMode: "range", groupBy: ["region"] });
  expect(recorded.requests[0]!.data).not.toHaveProperty("bucketSeconds");
});

test("panel max data points reaches every chart request, with Off and range opt-outs", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const recorder = recordingBackend();
  const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, recorder.backend);
  const target = { refId: "A", namespaceId: PLATFORM, definitionId: "definition", bucketSeconds: 5, aggregations: [{ kind: "sum" as const }] };
  const range = { from: { toDate: () => from }, to: { toDate: () => to } };
  await datasource.query({ maxDataPoints: 777, targets: [target, { ...target, refId: "B", sourceKind: "derived_metric" },
    { ...target, refId: "C", sourceKind: "inline_equation", equation: { expression: "A", inputs: [{ slot: 0, definitionId: "definition", version: 1, aggregation: { kind: "sum" }, filters: [], groupBy: [] }] } }], range });
  const bodies = recorder.requests.filter(r => r.method === "POST").map(r => r.data as BayouApiRequest);
  expect(bodies).toHaveLength(3);
  for (const body of bodies) expect(body.downsample).toEqual({ method: "lttb", maxPointsPerSeries: 777 });
  expect(bodies[0]!.bucketSeconds).toBe(5);
  recorder.requests.length = 0;
  await datasource.query({ maxDataPoints: 20, targets: [{ ...target, sampling: "off" }, { ...target, timeMode: "range" }], range });
  for (const entry of recorder.requests.filter(r => r.method === "POST")) expect(entry.data).not.toHaveProperty("downsample");
});

test("sampled metric frames carry real gaps and sampling notices", () => {
  const response = envelope([{ sourceVersionId: "v", version: 1, measurement: { kind: "aggregate", aggregation: "sum" }, labels: {},
    sampling: { method: "lttb", applied: true, originalPoints: 1000, returnedPoints: 3, requestedMaxPoints: 50, effectiveMaxPoints: 4 },
    points: [{ bucket: "2026-01-01T00:00:00Z", value: 1 }, { bucket: "2026-01-01T00:10:00Z", value: 2 }, { bucket: "2026-01-01T01:00:00Z", value: 3, breakBefore: true }] }]);
  const frame = responseToFrames(response, "A")[0]!;
  expect(frame.fields[1]!.values).toEqual([1, 2, null, 3]);
  expect(frame.meta?.notices).toHaveLength(2);
});


test("ranking stays per function, persists, and normalizes entire-range stats", () => {
  const ranking = { direction: "bottom" as const, limit: 5, by: "latest" as const };
  const target = JSON.parse(JSON.stringify({ refId: "A", namespaceId: PLATFORM, definitionId: "definition", ranking }));
  const charted = { kind: "sum" as const, groupBy: ["host"], ranking };
  expect(buildApiRequest(target, charted, from, to).ranking).toEqual(ranking);
  expect(buildApiRequest(target, { kind: "avg" }, from, to).ranking).toBeUndefined();
  expect(buildDerivedApiRequest({ ...target, timeMode: "range" }, from, to).ranking).toEqual({ ...ranking, by: "range" });
  expect(target.ranking.by).toBe("latest");
});


test("ranked panels disclose group selection without losing sampling notices", () => {
  const frames = [{ name: "sum", refId: "A", fields: [], length: 0,
    meta: { notices: [{ severity: "info" as const, text: "Chart sampled" }], custom: {} } }];
  const ranking = { direction: "bottom" as const, limit: 3, by: "latest" as const };
  const ranked = rankedFrames(frames, ranking);
  expect(ranked[0]!.meta!.notices.map(n => n.text)).toEqual(["Chart sampled", "Bottom 3 groups selected by last present value. Other groups are omitted."]);
  expect(ranked[0]!.meta!.custom.ranking).toEqual(ranking);
  expect(rankedFrames(frames)).toBe(frames);
});

test("unsampled dashboards and alert evaluation agree on active requests and numeric frames", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  await hegel.testAsync(async tc => {
    const sourceKind = tc.draw(gs.sampledFrom(["metric", "derived_metric", "inline_equation", "analysis"] as const));
    const stat = tc.draw(gs.booleans());
    const hasData = tc.draw(gs.booleans());
    const number = tc.draw(gs.integers({ minValue: -100_000, maxValue: 100_000 })) / 4;
    const version = tc.draw(gs.integers({ minValue: 1, maxValue: 100 }));
    const values = tc.draw(gs.arrays(gs.text({ alphabet: "a,é'\"\\ %_", maxSize: 8 }), { minSize: 1, maxSize: 4, unique: true }));
    const definitionId = "22222222-2222-4222-8222-222222222222";
    const filter = { label: "region", op: "in" as const, values };
    const pin = { slot: 2, definitionId, version, aggregation: { kind: "sum" as const }, groupBy: ["region"], filters: [filter], offsetSeconds: "1h" };
    const analysis = { operation: stat ? { kind: "slo" as const, output: "compliance" as const, objective: .99 } : { kind: "trend" as const, output: "slope" as const },
      inputs: (stat ? [0, 1] : [0]).map(slot => ({ ...pin, slot })), bucketSeconds: stat ? "$ignored" : "1m" };
    const query: BayouQuery = { refId: "A", sourceKind, namespaceId: PLATFORM, sampling: "off", timeMode: stat ? "range" : "series", definitionId,
      version: { mode: "number", number: version }, filters: [filter], aggregations: [{ kind: "sum", groupBy: ["region"] }, { kind: "max" }], groupBy: ["region"],
      bucketSeconds: stat ? "$ignored" : "1m",
      equation: sourceKind === "inline_equation" ? { expression: "C", inputs: [pin], bucketSeconds: stat ? "$ignored" : "1m" } : { expression: "$inactive", inputs: [] },
      analysis: sourceKind === "analysis" ? analysis : { operation: { kind: "correlation" }, inputs: [], bucketSeconds: "$inactive" } };
    const original = structuredClone(query);
    const dates = { from: from.toISOString(), to: to.toISOString() };
    const points = [{ bucket: dates.from, value: number }];
    const labels = { region: values[0]! };
    const chartSeries = hasData ? [{ labels, points }] : [];
    const equationResponse: ChartEquationResponse = { ...dates, apiVersion: "v1", source: { kind: "inline_equation", namespaceId: PLATFORM }, bucketSeconds: 60, series: chartSeries };
    const analysisResponse: AnalysisResponse = { ...dates, apiVersion: "v1", source: { kind: "analysis", namespaceId: PLATFORM }, operation: analysis.operation,
      timeMode: "range", unit: "ratio", notices: ["Analysis notice"], series: chartSeries };
    function catalogResponse(kind: "metric" | "derived_metric", measurement: Measurement): QueryResponse {
      return { ...dates, apiVersion: "v1", source: { kind, namespaceId: PLATFORM, definitionId },
        series: chartSeries.map(series => ({ ...series, sourceVersionId: definitionId, version, measurement })) };
    }
    const evaluation = parseGrafanaQuery({ query, ...dates, excludeInProgress: true });
    const sum = catalogResponse("metric", { kind: "aggregate", aggregation: "sum" });
    const max = catalogResponse("metric", { kind: "aggregate", aggregation: "max" });
    const derived = catalogResponse("derived_metric", { kind: "derived" });
    function metricResponse(index: number) { return sourceKind === "derived_metric" ? derived : index === 0 ? sum : max; }
    const posted: unknown[] = [];
    const datasource = new BayouDataSource({ uid: "test", jsonData: { excludeInProgress: true } }, {
      datasourceRequest: async <T>(request: Recorded) => {
        if (request.method === "GET") return { data: { namespaces } as T };
        const index = posted.push(request.data) - 1;
        return { data: (request.url.endsWith("/analysis") ? analysisResponse : request.url.endsWith("/equation") ? equationResponse : metricResponse(index)) as T };
      },
    });
    const dashboard = await datasource.query({ targets: [query], maxDataPoints: 10, range: { from: { toDate: () => from }, to: { toDate: () => to } } });
    expect(dashboard.error).toBeUndefined();
    const expectedCount = sourceKind === "metric" ? 2 : 1;
    expect(posted).toHaveLength(expectedCount);
    for (const request of posted) expect(request).not.toHaveProperty("downsample");
    const range = sourceKind === "analysis" || stat;
    for (const frame of dashboard.data) {
      expect(frame.fields.map(field => field.type)).toEqual(range ? ["number"] : ["time", "number"]);
      expect(frame.fields.at(-1)!.values).toEqual([number]);
      expect(frame.fields.at(-1)!.labels).toEqual(labels);
    }
    expect(dashboard.data).toHaveLength(hasData ? expectedCount : 0);
    if (evaluation.kind === "metric") expect(posted.map(parseQueryRequest)).toEqual(evaluation.requests);
    else if (evaluation.kind === "equation") expect(posted.map(parseChartEquationRequest)).toEqual([evaluation.request]);
    else expect(posted.map(parseAnalysisRequest)).toEqual([evaluation.request]);
    let metricIndex = 0;
    const { frames } = await executeGrafanaQuery(evaluation, { execute: async () => metricResponse(metricIndex++),
      executeEquation: async () => equationResponse, executeAnalysis: async () => analysisResponse });
    expect(frames.map((frame, index) => ({ ...frame, fields: frame.fields.map(field => {
      if (field.type === "time") return field;
      const { bayou_function, bayou_measurement, bayou_version, ...metricLabels } = field.labels!;
      expect(bayou_function).toBe(String(index));
      expect(bayou_measurement).toBe(field.name);
      if (evaluation.kind === "metric") expect(bayou_version).toBe(String(version));
      else expect(bayou_version).toBeUndefined();
      return { ...field, labels: metricLabels };
    }) }))).toEqual(dashboard.data);
    expect(query).toEqual(original);
  });
});

test("scoped dashboard literals serialize without rewriting the saved target; alerts reject active templates", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  await hegel.testAsync(async tc => {
    const values = tc.draw(gs.arrays(gs.text({ alphabet: "a,\"'%\\é$\0", maxSize: 12 }), { minSize: 1, maxSize: 5, unique: true }));
    const service = templateService({ region: ["dashboard-default"] });
    const recorded = recordingBackend();
    const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, recorded.backend, service);
    const query: BayouQuery = { refId: "A", namespaceId: PLATFORM, definitionId: "22222222-2222-4222-8222-222222222222", timeMode: "range",
      bucketSeconds: "$ignored", aggregations: [{ kind: "sum" }], filters: [{ label: "region", op: "in", values: ["$region"] }] };
    const original = structuredClone(query);
    const result = await datasource.query({ targets: [query], scopedVars: { region: { value: values, text: "repeated panel" } }, range: { from: { toDate: () => from }, to: { toDate: () => to } } });
    expect(result).toEqual({ data: [] });
    expect(recorded.requests[1]?.data).toMatchObject({ filters: [{ label: "region", op: "in", values }] });
    expect(recorded.requests[1]?.data).not.toHaveProperty("bucketSeconds");
    expect(() => parseGrafanaQuery({ query, from: from.toISOString(), to: to.toISOString() })).toThrow();
    expect(query).toEqual(original);
  });
});

test("variable metadata maps readable namespaces, selected kinds and current-version labels", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  await hegel.testAsync(async tc => {
    const names = tc.draw(gs.arrays(gs.text({ alphabet: "abcd é中,", minSize: 1, maxSize: 12 }), { minSize: 1, maxSize: 8 }));
    const labels = tc.draw(gs.subsequences(["region", "zone", "device", "platform"]));
    const namespaceId = tc.draw(gs.sampledFrom([PLATFORM, TEAM_A]));
    const types = names.map((_, index) => index % 2 === 0 ? "metric" as const : "derived_metric" as const);
    const definitions: BayouDefinitionMetadata[] = names.map((name, index) => {
      const definitionId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const shared = { namespaceId, definitionId, name, description: null, currentVersion: 3 };
      return types[index] === "derived_metric" ? { ...shared, kind: "derived_metric", minimumGranularitySeconds: 60, dimensions: labels.map(name => ({ name, id: name })),
        status: "current", outputUnit: null, formulaSummary: "A", dependencyIssues: [] }
        : { ...shared, kind: "metric", versions: [1, 3].map(version => ({ definitionId, sourceVersionId: `${definitionId}-v${version}`, version, valueType: "numeric", granularitySeconds: 60,
          labels: (version === 3 ? labels : ["historical"]).map(name => ({ name, path: `labels.${name}` })) })) };
    });
    const selected = definitions[tc.draw(gs.integers({ minValue: 0, maxValue: definitions.length - 1 }))]!;
    const recorded: Recorded[] = [];
    const datasource = new BayouDataSource({ uid: "test", jsonData: {} }, {
      datasourceRequest: async <T>(request: Recorded) => {
        recorded.push(request);
        const hasScope = new URL(request.url, "https://grafana.test").searchParams.has("namespaceId");
        return { data: (hasScope ? { definitions } : { namespaces }) as T };
      },
    }, templateService({ namespace: namespaceId, definition: selected.definitionId }));
    const scope = { refId: "V", namespaceId: "$namespace" };
    expect(await datasource.metricFindQuery({ refId: "V", queryType: "namespaces" })).toEqual(namespaces.map(({ id, name }) => ({ value: id, text: name })));
    for (const [queryType, kind] of [["metrics", "metric"], ["derived_metrics", "derived_metric"]] as const) {
      expect(await datasource.metricFindQuery({ ...scope, queryType })).toEqual(definitions.filter((_, index) => types[index] === kind).map(({ definitionId, name }) => ({ value: definitionId, text: name })));
    }
    expect(await datasource.metricFindQuery({ ...scope, queryType: "labels", sourceKind: selected.kind, definitionId: "$definition" })).toEqual(labels.map(name => ({ value: name, text: name })));
    expect(recorded.map(({ url, method }) => [method, new URL(url, "https://grafana.test").searchParams.get("namespaceId")])).toEqual([
      ["GET", null], ["GET", namespaceId], ["GET", namespaceId], ["GET", namespaceId],
    ]);
  });
});

test("getLabelValues discovers a saved trend in unsampled series mode and deduplicates its labels", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const requests: Recorded[] = [];
  const datasource = new BayouDataSource({ uid: "ds", jsonData: {} }, {
    datasourceRequest: async <T>(request: Recorded) => {
      requests.push(request);
      const query = parseQueryRequest(request.data);
      if (query.timeMode !== "series") throw new Error("Trend line requires series");
      return { data: envelope(["us", "eu", "us"].map(region => ({
        sourceVersionId: "version", version: 1, measurement: { kind: "derived" }, labels: { region }, points: [],
      })), "derived_metric") as T };
    },
  });
  const target: LabelDiscoveryTarget = { refId: "D", namespaceId: PLATFORM, sourceKind: "derived_metric", definitionId: TEAM_A,
    version: { mode: "number", number: 1 }, timeMode: "range", discoveryTimeMode: "series", bucketSeconds: "$unknown",
    groupBy: ["$unknown"], sampling: "auto", ranking: { direction: "top", limit: 1, by: "range" },
    filters: [{ label: "region", op: "in", values: ["$unknown"] }, { label: "platform", op: "in", values: ["desktop"] }] };
  expect(await datasource.getLabelValues(target, "region", "numeric", from, to)).toEqual(["eu", "us"]);
  const body = requests[0]?.data;
  expect(body).toMatchObject({ source: { kind: "derived_metric", version: { mode: "number", number: 1 } }, groupBy: ["region"],
    filters: [{ label: "platform", op: "in", values: ["desktop"] }] });
  expect(body).not.toHaveProperty("ranking");
  expect(body).not.toHaveProperty("downsample");
  expect(body).not.toHaveProperty("bucketSeconds");
});

test("gRPC panels and label variables use the authenticated resource and keep HTTP metadata", async () => {
  const { BayouDataSource } = await import("../src/datasource");
  const requests: Recorded[] = [];
  const datasource = new BayouDataSource({ uid: "ds", jsonData: { grpcUrl: "https://query.example.com", excludeInProgress: true } }, {
    datasourceRequest: async <T>(request: Recorded) => {
      requests.push(request);
      return { data: (request.method === "GET" ? { namespaces } : [
        { header: { start: from.toISOString(), end: to.toISOString(), timeMode: "SERIES", notices: [] } },
        { series: { sourceVersionId: "version", version: 2, labels: { region: "eu" }, measurement: { aggregate: "SUM" }, pointCount: 1 } },
        { chunk: { points: [{ timestamp: from.toISOString(), value: 0 }] } },
        { summary: { series: 1, points: 1 } },
      ]) as T };
    },
  });
  const target: BayouQuery = { refId: "A", namespaceId: PLATFORM, definitionId: "metric", bucketSeconds: "1m",
    filters: [{ label: "region", op: "not_in", values: ["us"] }], aggregations: [{ kind: "sum", groupBy: ["region"] }] };
  const result = await datasource.query({ targets: [target], maxDataPoints: 75, range: { from: { toDate: () => from }, to: { toDate: () => to } } });
  expect(result.error).toBeUndefined();
  expect(result.data[0]?.fields[1]?.values).toEqual([0]);
  expect(requests[0]?.url).toBe(metadataProxyPath("ds"));
  expect(requests[1]).toMatchObject({ method: "POST", url: "/api/datasources/uid/ds/resources/query",
    data: { window: { namespaceId: PLATFORM, bucket: "60s", excludeInProgress: true }, lttbMaxPoints: 75,
      metric: { version: { current: {} }, aggregation: { scalar: "SUM" } }, filters: [{ label: "region", op: "NOT_IN", values: ["us"] }] } });
  expect(await datasource.getLabelValues(target, "region", "numeric", from, to)).toEqual(["eu"]);
  expect(requests[2]).toMatchObject({ url: requests[1]!.url, data: { window: { timeMode: "RANGE" }, filters: [] } });
  expect((await datasource.testDatasource()).status).toBe("success");
  expect(requests.at(-1)?.url).toBe("/api/datasources/uid/ds/resources/health");
});

test("gRPC rejects malformed derived pins instead of selecting current", async () => {
  const { rpcRequest } = await import("../src/grpc");
  for (const number of [undefined, null, 0, 1.5, 2147483648]) {
    const data = buildDerivedApiRequest({ refId: "A", namespaceId: PLATFORM, definitionId: "derived",
      version: { mode: "number", number: number as number } }, from, to);
    expect(() => rpcRequest(data)).toThrow("version");
  }
});

test("gRPC chunks append in order to their own series", async () => {
  const { rpcResponse } = await import("../src/grpc");
  const request = buildApiRequest({ refId: "A", namespaceId: PLATFORM, definitionId: "metric" }, { kind: "sum" }, from, to);
  const series = (zone: string) => ({ series: { labels: { zone }, measurement: { aggregate: "SUM" }, version: 1, sourceVersionId: "v" } });
  const chunk = (value: number) => ({ chunk: { points: [{ timestamp: new Date(from.getTime() + value * 1000).toISOString(), value, breakBefore: false }] } });
  const response = rpcResponse(request, [
    { header: { timeMode: "SERIES", start: from.toISOString(), end: to.toISOString(), notices: [] } },
    series("west"), chunk(1), chunk(2), series("east"), chunk(3), { summary: { series: 2, points: 3 } },
  ]);
  expect(response.series.map(s => [s.labels.zone, s.points.map(p => p.value)])).toEqual([["west", [1, 2]], ["east", [3]]]);
});
