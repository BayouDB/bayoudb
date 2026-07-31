import { describe, expect, test } from "bun:test";

import type { Definition } from "@/components/console/api";
import { buildBrowserQuery, deriveHistoryQueryShape, initialBrowserQuery, queryChartData, queryTableRows } from "./query-browser";

const definition = {
  id: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  name: "Latency",
  metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
  version: 2,
  valueType: "numeric",
  granularitySeconds: 30,
  labels: [{ name: "region", path: "payload.region" }, { name: "platform", path: "payload.platform" }],
  schedulingStatus: "scheduled",
} as Definition;

describe("data browser model", () => {
  test("builds a bounded API request from current-version controls", () => {
    const state = initialBrowserQuery([definition], new Date("2027-01-15T09:00:00Z"));
    const request = buildBrowserQuery({ ...state, fromLocal: "2027-01-15T08:00", toLocal: "2027-01-15T09:00" });
    expect(request).toMatchObject({
      definitionId: definition.id,
      version: { mode: "current" },
      bucketSeconds: 30,
      aggregation: { kind: "sum" },
      groupBy: ["region", "platform"],
      seriesLimit: 100,
      pointLimit: 50_000,
    });
  });

  test("normalizes percentile controls and flattens percentile points for the table", () => {
    const state = initialBrowserQuery([definition]);
    expect(buildBrowserQuery({ ...state, aggregation: "percentiles", percentiles: "0.99, bad, 0.5" }).aggregation)
      .toEqual({ kind: "percentiles", values: [0.99, 0.5] });
    const rows = queryTableRows({
      apiVersion: "v1", definitionId: definition.id, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ metricId: definition.metricId, version: 2, labels: { region: "us" }, points: [{ bucket: "2027-01-15T08:00:00Z", value: { "0.5": 42, "0.99": 99 } }] }],
    });
    expect(rows.map(({ measurement, value }) => [measurement, value])).toEqual([["p50", 42], ["p99", 99]]);
    expect(queryChartData(rows).series).toHaveLength(2);
  });

  test("charts each API series and percentile independently without connecting unrelated points", () => {
    const rows = queryTableRows({
      apiVersion: "v1", definitionId: definition.id, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [
        { metricId: definition.metricId, version: 2, labels: { region: "eu" }, points: [
          { bucket: "2027-01-15T08:00:00Z", value: { "0.5": 10, "0.99": 20 } },
          { bucket: "2027-01-15T08:05:00Z", value: { "0.5": 11, "0.99": 21 } },
        ] },
        { metricId: definition.metricId, version: 2, labels: { region: "us" }, points: [
          { bucket: "2027-01-15T08:00:00Z", value: { "0.5": 30, "0.99": 40 } },
        ] },
      ],
    });
    const chart = queryChartData(rows);
    expect(chart.series).toHaveLength(4);
    expect(chart.points.map(({ bucket }) => bucket)).toEqual(["2027-01-15T08:00:00Z", "2027-01-15T08:05:00Z"]);
    // A bucket a series never reported omits the key entirely, so the line breaks instead of dropping to zero.
    expect(chart.series.map((key) => chart.points.filter((point) => point[key] !== undefined).length)).toEqual([2, 2, 1, 1]);
  });

  test("splits authored filter text into value sets and drops empty rows", () => {
    const state = initialBrowserQuery([definition]);
    const request = buildBrowserQuery({
      ...state,
      groupBy: [],
      filters: [
        { label: "platform", op: "not_like", values: "p%, bot%" },
        { label: "region", op: "in", values: " us , eu ,us, " },
        { label: "region", op: "not_in", values: "   " },
      ],
    });
    expect(request.groupBy).toEqual([]);
    expect(request.filters).toEqual([
      { label: "platform", op: "not_like", values: ["p%", "bot%"] },
      { label: "region", op: "in", values: ["us", "eu"] },
    ]);
  });

  test("derives a shared history shape and least common output bucket", () => {
    const shape = deriveHistoryQueryShape([
      definition,
      { ...definition, metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 1, granularitySeconds: 45, labels: [...definition.labels].reverse() },
    ]);
    expect(shape).toEqual({
      compatible: true,
      valueType: "numeric",
      granularitySeconds: 90,
      labels: [...definition.labels].sort((left, right) => left.name.localeCompare(right.name)),
    });
  });

  test("explains incompatible value types and labels before history submission", () => {
    expect(deriveHistoryQueryShape([definition, { ...definition, valueType: "string", version: 1 }])).toEqual({
      compatible: false,
      reason: "History contains both numeric and string versions.",
    });
    expect(deriveHistoryQueryShape([definition, { ...definition, version: 1, labels: [{ name: "region", path: "payload.region" }] }])).toEqual({
      compatible: false,
      reason: "History contains incompatible label declarations.",
    });
  });
});
