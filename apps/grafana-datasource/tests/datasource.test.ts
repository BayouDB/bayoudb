import { describe, expect, mock, test } from "bun:test";

mock.module("@grafana/data", () => ({ DataSourceApi: class { constructor(_: unknown) {} } }));
mock.module("@grafana/runtime", () => ({ getBackendSrv: () => { throw new Error("test must inject the backend service"); } }));

import { buildApiRequest, queryProxyPath, targetAggregations } from "../src/contract";
import type { GrafanaFrame } from "../src/mapping";
import { responseToFrames } from "../src/mapping";
import type { BayouApiRequest } from "../src/types";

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
    }, { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }, new Date("2027-01-15T08:00:00Z"), new Date("2027-01-15T09:00:00Z"));
    expect(request).toEqual({
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      version: { mode: "number", number: 2 },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      bucketSeconds: 300,
      aggregation: { kind: "percentiles", values: [0.5, 0.99] },
      groupBy: ["region"],
      filters: [{ label: "platform", op: "not_like", values: ["bot%"] }],
      seriesLimit: 1000,
      pointLimit: 50000,
    });
    expect(queryProxyPath("bayou uid/one")).toBe("/api/datasources/proxy/uid/bayou%20uid%2Fone/bayou/api/query/v1");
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
    const request = buildApiRequest(target, { kind: "sum" }, new Date("2027-01-15T08:00:00Z"), new Date("2027-01-15T09:00:00Z"));
    expect(request.filters).toEqual([{ label: "region", op: "in", values: ["us", "eu"] }]);
  });

  test("excludeInProgress is omitted by default and set only when requested", () => {
    const target = { refId: "A", definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a" };
    const from = new Date("2027-01-15T08:00:00Z");
    const to = new Date("2027-01-15T09:00:00Z");
    expect(buildApiRequest(target, { kind: "sum" }, from, to).excludeInProgress).toBeUndefined();
    expect(buildApiRequest(target, { kind: "sum" }, from, to, true).excludeInProgress).toBe(true);
  });

  test("a target charts exactly the functions it selects, and nothing when it selects none", () => {
    expect(targetAggregations({ refId: "A" })).toEqual([]);
    expect(targetAggregations({ refId: "A", aggregations: [] })).toEqual([]);
    // An unfinished percentile function holds no percentile to chart, so it is
    // not a selection either.
    expect(targetAggregations({ refId: "A", aggregations: [{ kind: "percentiles", values: [] }] })).toEqual([]);
    expect(targetAggregations({ refId: "A", aggregations: [{ kind: "max", groupBy: ["region"] }, { kind: "percentiles", values: [0.9] }] }))
      .toEqual([{ kind: "max", groupBy: ["region"] }, { kind: "percentiles", values: [0.9] }]);
  });

  test("maps scalar series to Grafana time fields with labels", () => {
    const frames = responseToFrames({
      apiVersion: "v1", definitionId: "definition", from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: "metric", version: 1, labels: { region: "us" }, points: [
        { bucket: "2027-01-15T08:00:00Z", value: 10 }, { bucket: "2027-01-15T08:05:00Z", value: 20 },
      ] }],
    }, "A", { kind: "sum" });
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

  test("creates one frame per percentile from one API series", () => {
    const frames = responseToFrames({
      apiVersion: "v1", definitionId: "definition", from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: "metric", version: 3, labels: {}, points: [{ bucket: "2027-01-15T08:00:00Z", value: { "0.5": 50, "0.99": 99, "0.999": 100 } }] }],
    }, "B", { kind: "percentiles", values: [0.5, 0.99, 0.999] });
    expect(frames.map(({ name }) => name)).toEqual(["p50 v3 global", "p99 v3 global", "p99.9 v3 global"]);
    expect(frames.map(({ fields }) => fields[1]?.values)).toEqual([[50], [99], [100]]);
  });

  test("rejects malformed upstream points instead of charting them", () => {
    expect(() => responseToFrames({
      apiVersion: "v1", definitionId: "definition", from: "x", to: "y",
      series: [{ metricId: "metric", version: 1, labels: {}, points: [{ bucket: "bad", value: 1 }] }],
    }, "A", { kind: "sum" })).toThrow("non-finite");
  });

  test("one target charts every selected function as its own request and legend", async () => {
    const requests: Array<{ url: string; method: string; data: BayouApiRequest }> = [];
    const scalar = {
      apiVersion: "v1" as const, definitionId: "definition", from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: "metric", version: 1, labels: {}, points: [{ bucket: "2027-01-15T08:00:00Z", value: 10 }] }],
    };
    const percentile = {
      ...scalar,
      series: [{ metricId: "metric", version: 1, labels: {}, points: [{ bucket: "2027-01-15T08:00:00Z", value: { "0.5": 9, "0.99": 11 } }] }],
    };
    const backend = {
      datasourceRequest: async <T>(request: { url: string; method: string; data: BayouApiRequest }): Promise<{ data: T }> => {
        requests.push(request);
        return { data: (request.data.aggregation.kind === "percentiles" ? percentile : scalar) as T };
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
      range: { from: { toDate: () => new Date("2027-01-15T08:00:00Z") }, to: { toDate: () => new Date("2027-01-15T09:00:00Z") } },
    });
    expect(requests).toHaveLength(4);
    expect(requests.map(({ data }) => data.aggregation.kind)).toEqual(["count", "sum", "last", "percentiles"]);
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
  });

  test("excludeInProgress datasource option propagates to every query request", async () => {
    const requests: Array<{ data: BayouApiRequest }> = [];
    const backend = {
      datasourceRequest: async <T>(request: { url: string; method: string; data?: unknown }): Promise<{ data: T }> => {
        requests.push(request as { data: BayouApiRequest });
        return { data: { apiVersion: "v1" as const, definitionId: "definition", from: "", to: "", series: [] } as T };
      },
    };
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou", jsonData: { excludeInProgress: true } }, backend);
    await datasource.query({
      targets: [{ refId: "A", definitionId: "definition", aggregations: [{ kind: "sum" }] }],
      range: { from: { toDate: () => new Date("2027-01-15T08:00:00Z") }, to: { toDate: () => new Date("2027-01-15T09:00:00Z") } },
    });
    expect(requests.map(({ data }) => data.excludeInProgress)).toEqual([true]);

    const off = new BayouDataSource({ uid: "bayou", jsonData: {} }, backend);
    await off.query({
      targets: [{ refId: "A", definitionId: "definition", aggregations: [{ kind: "sum" }] }],
      range: { from: { toDate: () => new Date("2027-01-15T08:00:00Z") }, to: { toDate: () => new Date("2027-01-15T09:00:00Z") } },
    });
    expect(requests.at(-1)?.data.excludeInProgress).toBeUndefined();
  });

  test("discovers definitions and label values through the authenticated proxy", async () => {
    const requests: Array<{ url: string; method: string; data?: unknown }> = [];
    const definitions = [{
      definitionId: "definition",
      name: "Login latency",
      description: null,
      currentVersion: 1,
      versions: [{
        definitionId: "definition",
        metricId: "metric",
        version: 1,
        valueType: "numeric" as const,
        granularitySeconds: 30,
        labels: [{ name: "region", path: "context.region" }],
      }],
    }];
    const backend = {
      datasourceRequest: async <T>(request: { url: string; method: string; data?: unknown }): Promise<{ data: T }> => {
        requests.push(request);
        if (request.method === "GET") return { data: { definitions } as T };
        return { data: {
          apiVersion: "v1",
          definitionId: "definition",
          from: "2027-01-15T08:00:00Z",
          to: "2027-01-15T09:00:00Z",
          series: [
            { metricId: "metric", version: 1, labels: { region: "us-west" }, points: [] },
            { metricId: "metric", version: 1, labels: { region: "eu-west" }, points: [] },
          ],
        } as T };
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
      new Date("2027-01-15T08:00:00Z"),
      new Date("2027-01-15T09:00:00Z"),
    )).toEqual(["eu-west", "us-west"]);
    expect(requests[0]).toEqual({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1/metadata", method: "GET" });
    expect(requests[1]).toMatchObject({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1", method: "POST" });
    expect(requests[1]!.data).toMatchObject({
      aggregation: { kind: "count" },
      bucketSeconds: 3600,
      groupBy: ["region"],
      filters: [],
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
