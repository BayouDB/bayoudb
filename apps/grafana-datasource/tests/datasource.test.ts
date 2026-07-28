import { describe, expect, test } from "bun:test";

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
    expect(frames[0]?.fields[1]).toEqual({ name: "Value", type: "number", values: [10, 20], labels: { region: "us" } });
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
});
