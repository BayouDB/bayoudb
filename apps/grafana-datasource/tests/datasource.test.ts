import { describe, expect, mock, test } from "bun:test";

mock.module("@grafana/data", () => ({ DataSourceApi: class { constructor(_: unknown) {} } }));
mock.module("@grafana/runtime", () => ({ getBackendSrv: () => { throw new Error("test must inject the backend service"); } }));

import { buildApiRequest, queryProxyPath } from "../src/contract";
import { responseToFrames } from "../src/mapping";

describe("BayouDB Grafana datasource", () => {
  test("maps Grafana range and target controls onto the frozen Query API contract", () => {
    const request = buildApiRequest({
      refId: "A",
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      version: { mode: "number", number: 2 },
      bucketSeconds: 300,
      aggregation: { kind: "percentiles", values: [0.5, 0.99] },
      groupBy: ["region"],
      filters: [{ label: "platform", op: "not_like", value: "bot%" }],
    }, new Date("2027-01-15T08:00:00Z"), new Date("2027-01-15T09:00:00Z"));
    expect(request).toEqual({
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      version: { mode: "number", number: 2 },
      from: "2027-01-15T08:00:00.000Z",
      to: "2027-01-15T09:00:00.000Z",
      bucketSeconds: 300,
      aggregation: { kind: "percentiles", values: [0.5, 0.99] },
      groupBy: ["region"],
      filters: [{ label: "platform", op: "not_like", value: "bot%" }],
      seriesLimit: 1000,
      pointLimit: 50000,
    });
    expect(queryProxyPath("bayou uid/one")).toBe("/api/datasources/proxy/uid/bayou%20uid%2Fone/bayou/api/query/v1");
  });

  test("maps scalar series to Grafana time fields with labels", () => {
    const frames = responseToFrames({
      apiVersion: "v1", definitionId: "definition", from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: "metric", version: 1, labels: { region: "us" }, points: [
        { bucket: "2027-01-15T08:00:00Z", value: 10 }, { bucket: "2027-01-15T08:05:00Z", value: 20 },
      ] }],
    }, "A");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ name: "v1 region=us", refId: "A", length: 2 });
    expect(frames[0]?.fields[1]).toEqual({ name: "Value", type: "number", values: [10, 20], config: {}, labels: { region: "us" } });
  });

  test("creates one frame per percentile from one API series", () => {
    const frames = responseToFrames({
      apiVersion: "v1", definitionId: "definition", from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: "metric", version: 3, labels: {}, points: [{ bucket: "2027-01-15T08:00:00Z", value: { "0.5": 50, "0.99": 99, "0.999": 100 } }] }],
    }, "B");
    expect(frames.map(({ name }) => name)).toEqual(["v3 global p50", "v3 global p99", "v3 global p99.9"]);
    expect(frames.map(({ fields }) => fields[1]?.values)).toEqual([[50], [99], [100]]);
  });

  test("rejects malformed upstream points instead of charting them", () => {
    expect(() => responseToFrames({
      apiVersion: "v1", definitionId: "definition", from: "x", to: "y",
      series: [{ metricId: "metric", version: 1, labels: {}, points: [{ bucket: "bad", value: 1 }] }],
    }, "A")).toThrow("non-finite");
  });

  test("datasource query uses the proxy, skips hidden targets, and maps scalar and percentile frames", async () => {
    const requests: Array<{ url: string; method: string; data: unknown }> = [];
    const scalar = {
      apiVersion: "v1" as const, definitionId: "definition", from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: "metric", version: 1, labels: {}, points: [{ bucket: "2027-01-15T08:00:00Z", value: 10 }] }],
    };
    const percentile = {
      ...scalar,
      series: [{ metricId: "metric", version: 1, labels: {}, points: [{ bucket: "2027-01-15T08:00:00Z", value: { "0.5": 9, "0.99": 11 } }] }],
    };
    const backend = {
      datasourceRequest: async <T>(request: { url: string; method: string; data: unknown }): Promise<{ data: T }> => {
        requests.push(request);
        const kind = (request.data as { aggregation: { kind: string } }).aggregation.kind;
        return { data: (kind === "percentiles" ? percentile : scalar) as T };
      },
    };
    const { BayouDataSource } = await import("../src/datasource");
    const datasource = new BayouDataSource({ uid: "bayou uid", jsonData: {} }, backend);
    const result = await datasource.query({
      targets: [
        { refId: "A", definitionId: "definition", aggregation: { kind: "sum" } },
        { refId: "hidden", definitionId: "definition", hide: true },
        { refId: "B", definitionId: "definition", aggregation: { kind: "percentiles", values: [0.5, 0.99] } },
      ],
      range: { from: { toDate: () => new Date("2027-01-15T08:00:00Z") }, to: { toDate: () => new Date("2027-01-15T09:00:00Z") } },
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ url: "/api/datasources/proxy/uid/bayou%20uid/bayou/api/query/v1", method: "POST" });
    expect((requests[0]!.data as { definitionId: string }).definitionId).toBe("definition");
    expect(result.data).toHaveLength(3);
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
      { refId: "A", definitionId: "definition", version: { mode: "current" }, filters: [{ label: "region", op: "equals", value: "" }] },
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
