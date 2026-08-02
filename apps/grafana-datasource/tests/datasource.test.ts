import { describe, expect, mock, test } from "bun:test";

mock.module("@grafana/data", () => ({ DataSourceApi: class { constructor(_: unknown) {} } }));
mock.module("@grafana/runtime", () => ({ getBackendSrv: () => { throw new Error("test must inject the backend service"); } }));

import { buildApiRequest, buildDerivedApiRequest, isDerivedTarget, queryProxyPath, targetAggregations } from "../src/contract";
import type { GrafanaFrame } from "../src/mapping";
import { responseToFrames } from "../src/mapping";
import type { BayouApiRequest, BayouApiResponse, BayouApiSeries, BayouSourceKind } from "../src/types";

const from = new Date("2027-01-15T08:00:00Z");
const to = new Date("2027-01-15T09:00:00Z");

function envelope(series: BayouApiSeries[], kind: BayouSourceKind = "metric"): BayouApiResponse {
  return {
    apiVersion: "v1",
    source: { kind, definitionId: "definition" },
    from: "2027-01-15T08:00:00Z",
    to: "2027-01-15T09:00:00Z",
    series,
  };
}

describe("BayouDB Grafana datasource", () => {
  test("maps Grafana range and target controls onto the frozen Query API contract", () => {
    // The charted function owns the projection; the wire aggregation must not carry it.
    const request = buildApiRequest({
      refId: "A",
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      version: { mode: "number", number: 2 },
      bucketSeconds: 300,
      aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }],
      filters: [{ label: "platform", op: "not_like", values: ["bot%"] }],
    }, { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }, from, to);
    expect(request).toEqual({
      // Everything naming the source lives under `source`; nothing about the
      // definition, its version, or its aggregation is a top-level field.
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
    expect(queryProxyPath("bayou uid/one")).toBe("/api/datasources/proxy/uid/bayou%20uid%2Fone/bayou/api/query/v1");
  });

  test("a derived target names its source and never an aggregation of its own", () => {
    const request = buildDerivedApiRequest({
      refId: "A",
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
      sourceKind: "derived_metric",
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0cccc",
      version: { mode: "all" },
    }, from, to);
    expect(stray.source.version).toEqual({ mode: "current" });
    expect(stray.groupBy).toEqual([]);
    expect(stray.excludeInProgress).toBeUndefined();

    expect(() => buildDerivedApiRequest({ refId: "A", sourceKind: "derived_metric" }, from, to)).toThrow("definition UUID");
  });

  test("an unfinished filter row never reaches the API and never blanks the panel", () => {
    const target = {
      refId: "A",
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
    const target = { refId: "A", definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a" };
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
        { refId: "A", definitionId: "definition", aggregations: [{ kind: "count" }, { kind: "sum", groupBy: ["region"] }, { kind: "last", groupBy: ["region"] }, { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region", "platform"] }] },
        { refId: "hidden", definitionId: "definition", hide: true },
        // A target that selects no function issues no request at all.
        { refId: "empty", definitionId: "definition", aggregations: [] },
        { refId: "unbuilt" },
      ],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests).toHaveLength(4);
    expect(requests.map(({ data }) => data.source.kind === "metric" ? data.source.aggregation.kind : "derived")).toEqual(["count", "sum", "last", "percentiles"]);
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

    // Two selected functions on one base target are exactly two requests; a
    // derived target is exactly one however much stale selection it carries.
    requests.length = 0;
    await datasource.query({
      targets: [{ refId: "M", definitionId: "definition", aggregations: [{ kind: "sum" }, { kind: "avg" }] }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests).toHaveLength(2);

    requests.length = 0;
    const derivedFrames = await datasource.query({
      targets: [{
        refId: "D",
        sourceKind: "derived_metric",
        definitionId: "derived-definition",
        groupBy: ["region"],
        aggregations: [{ kind: "sum" }, { kind: "avg" }],
      }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.data.source).toEqual({ kind: "derived_metric", definitionId: "derived-definition", version: { mode: "current" } });
    expect(requests[0]!.data.groupBy).toEqual(["region"]);
    expect((derivedFrames.data as GrafanaFrame[]).map(({ name }) => name)).toEqual(["value v2 global"]);
  });

  test("excludeInProgress datasource option propagates to every query request", async () => {
    const requests: Array<{ data: BayouApiRequest }> = [];
    const backend = {
      datasourceRequest: async <T>(request: { url: string; method: string; data?: unknown }): Promise<{ data: T }> => {
        requests.push(request as { data: BayouApiRequest });
        return { data: envelope([]) as T };
      },
    };
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: { excludeInProgress: true } }, backend);
    await datasource.query({
      targets: [
        { refId: "A", definitionId: "definition", aggregations: [{ kind: "sum" }] },
        { refId: "D", sourceKind: "derived_metric", definitionId: "derived-definition" },
      ],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests.map(({ data }) => data.excludeInProgress)).toEqual([true, true]);

    const off = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    await off.query({
      targets: [{ refId: "A", definitionId: "definition", aggregations: [{ kind: "sum" }] }],
      range: { from: { toDate: () => from }, to: { toDate: () => to } },
    });
    expect(requests.at(-1)?.data.excludeInProgress).toBeUndefined();
  });

  test("discovers definitions and label values through the authenticated proxy", async () => {
    const requests: Array<{ url: string; method: string; data?: unknown }> = [];
    const definitions = [{
      kind: "metric" as const,
      definitionId: "definition",
      name: "Login latency",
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
      definitionId: "derived-definition",
      name: "Checkout error share",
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
      datasourceRequest: async <T>(request: { url: string; method: string; data?: unknown }): Promise<{ data: T }> => {
        requests.push(request);
        if (request.method === "GET") return { data: { definitions } as T };
        return { data: discovered((request.data as BayouApiRequest).source.kind) as T };
      },
    };
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou uid", jsonData: {} }, backend);

    expect(await datasource.getQueryDefinitions()).toEqual(definitions);
    expect(await datasource.getLabelValues(
      { refId: "A", definitionId: "definition", version: { mode: "current" }, filters: [{ label: "region", op: "in", values: [] }] },
      "region",
      "numeric",
      30,
      from,
      to,
    )).toEqual(["eu-west", "us-west"]);
    expect(requests[0]).toEqual({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1/metadata", method: "GET" });
    expect(requests[1]).toMatchObject({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1", method: "POST" });
    expect(requests[1]!.data).toMatchObject({
      source: { kind: "metric", definitionId: "definition", aggregation: { kind: "count" } },
      bucketSeconds: 3600,
      groupBy: ["region"],
      filters: [],
    });

    // A derived filter discovers its values through the derived query itself,
    // grouped by the one dimension being edited: there is no aggregation to ask
    // for, and the dimension's own filter must not hide the rest of its values.
    expect(await datasource.getLabelValues(
      { refId: "D", sourceKind: "derived_metric", definitionId: "derived-definition", groupBy: [], filters: [{ label: "region", op: "in", values: ["eu-west"] }] },
      "region",
      "numeric",
      60,
      from,
      to,
    )).toEqual(["eu-west", "us-west"]);
    expect(requests[2]!.data).toEqual({
      source: { kind: "derived_metric", definitionId: "derived-definition", version: { mode: "current" } },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      bucketSeconds: 3600,
      groupBy: ["region"],
      filters: [],
      seriesLimit: 1000,
      pointLimit: 50000,
    });
  });

  test("health reports successful and failed proxy requests without leaking upstream detail", async () => {
    const { BayouDataSource } = await import("../src/datasource");
    let fail = false;
    const requests: unknown[] = [];
    const backend = {
      datasourceRequest: async <T>(request: unknown): Promise<{ data: T }> => {
        requests.push(request);
        if (fail) throw new Error("upstream credential detail");
        return { data: {} as T };
      },
    };
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    expect(await datasource.testDatasource()).toEqual({ status: "success", message: "BayouDB Query API is reachable and the machine credential is authorized." });
    fail = true;
    expect(await datasource.testDatasource()).toEqual({ status: "error", message: "BayouDB metadata discovery failed. Check the API origin and query key." });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({ url: "/api/datasources/proxy/uid/bayou/bayou/api/query/v1/metadata", method: "GET" });
  });
});
