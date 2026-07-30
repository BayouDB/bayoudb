import { describe, expect, test } from "bun:test";

import { parseQueryRequest } from "./contract";
import { executeMetricQueryUsing } from "./service";

const base = {
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  from: "2027-01-01T00:00:00Z",
  to: "2027-01-01T01:00:00Z",
  bucketSeconds: 300,
  aggregation: { kind: "sum" },
  groupBy: ["region"],
};
const metric = {
  definitionId: base.definitionId,
  metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
  version: 1,
  valueType: "numeric" as const,
  granularitySeconds: 5,
  labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }],
};

describe("aggregate query service", () => {
  test("returns deterministic series and finite values", async () => {
    const response = await executeMetricQueryUsing(parseQueryRequest(base), {
      resolve: async () => [metric],
      execute: async () => [
        JSON.stringify({ selected_metric_id: metric.metricId, bucket: "2027-01-01T00:05:00Z", projected_labels: { region: "us" }, value: 3 }),
        JSON.stringify({ selected_metric_id: metric.metricId, bucket: "2027-01-01T00:00:00Z", projected_labels: { region: "eu" }, value: 2 }),
      ].join("\n"),
    });
    expect(response.apiVersion).toBe("v1");
    expect(response.series.map((series) => series.labels.region)).toEqual(["eu", "us"]);
  });

  test("rejects undeclared labels, incompatible buckets and value types before ClickHouse", async () => {
    let calls = 0;
    const execute = async () => { calls += 1; return ""; };
    for (const input of [
      { ...base, groupBy: ["secret"] },
      { ...base, bucketSeconds: 7 },
      { ...base, aggregation: { kind: "approx_distinct" } },
    ]) await expect(executeMetricQueryUsing(parseQueryRequest(input), { resolve: async () => [metric], execute })).rejects.toThrow();
    expect(calls).toBe(0);
  });

  /**
   * A string metric asking for a numeric kind is rejected before ClickHouse.
   * This matters: a string-metric row reads `argMaxMerge(num_last)` as `0` —
   * a plausible number — and `varPopMerge(num_var)` as `nan`. The value-type
   * check is what keeps either from reaching a caller.
   */
  test("a string metric cannot request a numeric kind", async () => {
    let calls = 0;
    const execute = async () => { calls += 1; return ""; };
    const stringMetric = { ...metric, valueType: "string" as const };
    for (const kind of ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev"]) {
      await expect(executeMetricQueryUsing(parseQueryRequest({ ...base, aggregation: { kind } }), {
        resolve: async () => [stringMetric],
        execute,
      })).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });

  test("maps multiple percentiles from one row", async () => {
    const request = parseQueryRequest({ ...base, aggregation: { kind: "percentiles", values: [0.99, 0.5] } });
    const response = await executeMetricQueryUsing(request, {
      resolve: async () => [metric],
      execute: async () => JSON.stringify({ selected_metric_id: metric.metricId, bucket: "2027-01-01T00:00:00Z", projected_labels: {}, values: [5, 99] }),
    });
    expect(response.series[0]?.points[0]?.value).toEqual({ "0.5": 5, "0.99": 99 });
  });

  test("queries compatible history once and enforces the version fan-out cap", async () => {
    let calls = 0;
    const second = { ...metric, metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 2 };
    await executeMetricQueryUsing(parseQueryRequest({ ...base, version: { mode: "all" } }), {
      resolve: async () => [metric, second],
      execute: async (_sql, parameters) => { calls += 1; expect(parameters?.metric_id_1?.value).toBe(second.metricId); return ""; },
    });
    expect(calls).toBe(1);
    await expect(executeMetricQueryUsing(parseQueryRequest({ ...base, version: { mode: "all" } }), {
      resolve: async () => Array.from({ length: 65 }, (_, index) => ({ ...metric, metricId: `018f47a8-20cf-7af7-8f14-${String(index).padStart(12, "0")}`, version: index + 1 })),
      execute: async () => "",
    })).rejects.toThrow("Request validation failed");
  });

  test("excludeInProgress drops a half-filled current bucket but keeps completed ones", async () => {
    const now = Date.now();
    const bucket = (offsetMs: number) => new Date(now + offsetMs).toISOString().replace(/\.\d{3}Z$/, "Z");
    // bucketSeconds 300: a bucket ending in the past is complete, one ending in the future is in progress.
    const completed = bucket(-600_000);   // started 600s ago, ends 300s ago
    const inProgress = bucket(-100_000);  // started 100s ago, ends 200s from now
    const rows = (excludeInProgress: boolean) => executeMetricQueryUsing(parseQueryRequest({ ...base, excludeInProgress }), {
      resolve: async () => [metric],
      execute: async () => [
        JSON.stringify({ selected_metric_id: metric.metricId, bucket: completed, projected_labels: { region: "us" }, value: 3 }),
        JSON.stringify({ selected_metric_id: metric.metricId, bucket: inProgress, projected_labels: { region: "us" }, value: 9 }),
      ].join("\n"),
    });
    expect((await rows(false)).series[0]?.points.map((point) => point.value)).toEqual([3, 9]);
    expect((await rows(true)).series[0]?.points.map((point) => point.value)).toEqual([3]);
  });
});
