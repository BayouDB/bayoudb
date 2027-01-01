import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { parseQueryRequest } from "./contract";
import type { QuerySeries } from "./types";
import type { DerivedQueryExecutionResult } from "./derived-service";
import { executeQueryUsing, type QueryDependencies } from "./service";

const DEFINITION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09800";
const base = {
  namespaceId: NAMESPACE_ID,
  source: { kind: "metric", definitionId: DEFINITION_ID, aggregation: { kind: "sum" } },
  from: "2027-01-01T00:00:00Z",
  to: "2027-01-01T01:00:00Z",
  bucketSeconds: 300,
  groupBy: ["region"],
};
const metric = {
  definitionId: DEFINITION_ID,
  sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
  version: 1,
  valueType: "numeric" as const,
  granularitySeconds: 5,
  labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }],
};

function withSource(overrides: Record<string, unknown>) {
  return { ...base, source: { ...base.source, ...overrides } };
}

/** A derived executor that must not be reached by a base-metric request. */
const unusedDerived: QueryDependencies["executeDerived"] = async () => {
  throw new Error("the derived branch must not run for a metric source");
};

function dependencies(overrides: Partial<QueryDependencies>): QueryDependencies {
  return { resolve: async () => [metric], execute: async () => "", executeDerived: unusedDerived, ...overrides };
}

describe("aggregate query service", () => {
  test("range history needs no shared interval and does not post-filter its synthetic point", async () => {
    const second = { ...metric, sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 2, granularitySeconds: 7 };
    const response = await executeQueryUsing(parseQueryRequest({
      ...withSource({ version: { mode: "all" } }), timeMode: "range", bucketSeconds: undefined, excludeInProgress: true,
    }), dependencies({
      resolve: async () => [metric, second],
      execute: async (sql) => {
        expect(sql).toContain("INTERVAL 5 SECOND <= now64(3)");
        expect(sql).toContain("INTERVAL 7 SECOND <= now64(3)");
        return [metric, second].map((item) => JSON.stringify({ selected_metric_id: item.sourceVersionId, bucket: base.from, projected_labels: {}, value: item.version })).join("\n");
      },
    }), "default");
    expect(response.series.map(({ version, points }) => [version, points[0]!.value])).toEqual([[1, 1], [2, 2]]);
  });

  test("returns deterministic series and a metric envelope", async () => {
    let resolvedNamespace = "";
    const response = await executeQueryUsing(parseQueryRequest(base), dependencies({
      resolve: async (namespaceId) => { resolvedNamespace = namespaceId; return [metric]; },
      execute: async () => [
        JSON.stringify({ selected_metric_id: metric.sourceVersionId, bucket: "2027-01-01T00:05:00Z", projected_labels: { region: "us" }, value: 3 }),
        JSON.stringify({ selected_metric_id: metric.sourceVersionId, bucket: "2027-01-01T00:00:00Z", projected_labels: { region: "eu" }, value: 2 }),
      ].join("\n"),
    }), "default");
    expect(response.apiVersion).toBe("v1");
    // Membership is proved in Postgres, so the namespace the caller named is
    // the one resolution was asked about and the one the envelope reports.
    expect(resolvedNamespace).toBe(NAMESPACE_ID);
    expect(response.source).toEqual({ namespaceId: NAMESPACE_ID, kind: "metric", definitionId: DEFINITION_ID });
    expect(response.series.map((series) => series.labels.region)).toEqual(["eu", "us"]);
    expect(response.series[0]).toMatchObject({
      sourceVersionId: metric.sourceVersionId,
      version: 1,
      measurement: { kind: "aggregate", aggregation: "sum" },
    });
  });

  test("rejects undeclared labels, incompatible buckets and value types before ClickHouse", async () => {
    let calls = 0;
    const execute = async () => { calls += 1; return ""; };
    for (const input of [
      { ...base, groupBy: ["secret"] },
      { ...base, bucketSeconds: 7 },
      withSource({ aggregation: { kind: "approx_distinct" } }),
    ]) await expect(executeQueryUsing(parseQueryRequest(input), dependencies({ execute }), "default")).rejects.toThrow();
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
    for (const kind of ["min", "max", "sum", "avg", "first", "last", "variance", "stddev"]) {
      await expect(executeQueryUsing(parseQueryRequest(withSource({ aggregation: { kind } })), dependencies({
        resolve: async () => [stringMetric],
        execute,
      }), "default")).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });

  test("splits one percentile row into one scalar series per level", async () => {
    const request = parseQueryRequest(withSource({ aggregation: { kind: "percentiles", values: [0.99, 0.5] } }));
    const response = await executeQueryUsing(request, dependencies({
      execute: async () => JSON.stringify({ selected_metric_id: metric.sourceVersionId, bucket: "2027-01-01T00:00:00Z", projected_labels: {}, values: [5, 99] }),
    }), "default");
    // Every point stays a number: a reader never unpacks an object value.
    expect(response.series.map((series) => series.measurement)).toEqual([
      { kind: "percentile", level: 0.5 },
      { kind: "percentile", level: 0.99 },
    ]);
    expect(response.series.map((series) => series.points[0]?.value)).toEqual([5, 99]);
  });

  test("queries compatible history once and enforces the version fan-out cap", async () => {
    let calls = 0;
    const second = { ...metric, sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 2 };
    await executeQueryUsing(parseQueryRequest(withSource({ version: { mode: "all" } })), dependencies({
      resolve: async () => [metric, second],
      execute: async (_sql, parameters) => { calls += 1; expect(parameters?.metric_id_1?.value).toBe(second.sourceVersionId); return ""; },
    }), "default");
    expect(calls).toBe(1);
    await expect(executeQueryUsing(parseQueryRequest(withSource({ version: { mode: "all" } })), dependencies({
      resolve: async () => Array.from({ length: 65 }, (_, index) => ({ ...metric, sourceVersionId: `018f47a8-20cf-7af7-8f14-${String(index).padStart(12, "0")}`, version: index + 1 })),
    }), "default")).rejects.toThrow("Request validation failed");
  });

  test("excludeInProgress drops a half-filled current bucket but keeps completed ones", async () => {
    const now = Date.now();
    const bucket = (offsetMs: number) => new Date(now + offsetMs).toISOString().replace(/\.\d{3}Z$/, "Z");
    // bucketSeconds 300: a bucket ending in the past is complete, one ending in the future is in progress.
    const completed = bucket(-600_000);   // started 600s ago, ends 300s ago
    const inProgress = bucket(-100_000);  // started 100s ago, ends 200s from now
    const rows = (excludeInProgress: boolean) => executeQueryUsing(parseQueryRequest({ ...base, excludeInProgress }), dependencies({
      execute: async () => [
        JSON.stringify({ selected_metric_id: metric.sourceVersionId, bucket: completed, projected_labels: { region: "us" }, value: 3 }),
        JSON.stringify({ selected_metric_id: metric.sourceVersionId, bucket: inProgress, projected_labels: { region: "us" }, value: 9 }),
      ].join("\n"),
    }), "default");
    expect((await rows(false)).series[0]?.points.map((point) => point.value)).toEqual([3, 9]);
    expect((await rows(true)).series[0]?.points.map((point) => point.value)).toEqual([3]);
  });

  test("dispatches a derived source to the derived executor and never to the base path", async () => {
    const derivedResult: DerivedQueryExecutionResult = {
      sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987d",
      version: 4,
      series: [{ labels: { region: "us" }, points: [{ bucket: "2027-01-01T00:00:00.000Z", value: 12.5 }] }],
    };
    let baseCalls = 0;
    const response = await executeQueryUsing(
      parseQueryRequest({ ...base, source: { kind: "derived_metric", definitionId: DEFINITION_ID } }),
      {
        resolve: async () => { baseCalls += 1; return [metric]; },
        execute: async () => { baseCalls += 1; return ""; },
        executeDerived: async (request) => {
          expect(request).toMatchObject({ namespaceId: NAMESPACE_ID, definitionId: DEFINITION_ID, version: { mode: "current" }, bucketSeconds: 300, groupBy: ["region"] });
          return derivedResult;
        },
      }, "default",
    );
    expect(baseCalls).toBe(0);
    expect(response.source).toEqual({ namespaceId: NAMESPACE_ID, kind: "derived_metric", definitionId: DEFINITION_ID });
    expect(response.series).toEqual([{
      sourceVersionId: derivedResult.sourceVersionId,
      version: 4,
      measurement: { kind: "derived" },
      labels: { region: "us" },
      points: [{ bucket: "2027-01-01T00:00:00.000Z", value: 12.5 }],
    }]);
  });
});

test("nearby percentile levels keep exact measurement identity with and without sampling", () => hegel.testAsync(async tc => {
  const start = tc.draw(gs.integers({ minValue: 1, maxValue: 999_999 }));
  const low = start / 1_000_000;
  const high = low + tc.draw(gs.integers({ minValue: 1, maxValue: 4 })) / 10_000_000;
  const offset = tc.draw(gs.integers({ minValue: -1000, maxValue: 1000 }));
  const levels = tc.draw(gs.permutations([low, high, low]));
  const body = withSource({ aggregation: { kind: "percentiles", values: levels } });
  const bucket = new Date(base.from).toISOString();
  const labels = { region: "us" };
  const expected = [low, high].map<QuerySeries>((level, index) => ({
    sourceVersionId: metric.sourceVersionId, version: 1, measurement: { kind: "percentile", level }, labels,
    points: [{ bucket, value: offset + index }],
  }));
  const unsampled = await executeQueryUsing(parseQueryRequest(body), dependencies({
    execute: async () => JSON.stringify({ selected_metric_id: metric.sourceVersionId, bucket, projected_labels: labels, values: [offset, offset + 1] }),
  }), "default");
  const sampled = await executeQueryUsing(parseQueryRequest({ ...body, downsample: { method: "lttb", maxPointsPerSeries: 1 } }), dependencies({
    execute: async () => expected.map((_, index) => JSON.stringify({ identity: metric.sourceVersionId, labels, measurement_index: index,
      run_index: 1, run_count: 1, original_points: 1, per_run_budget: 1, effective_budget: 1, sampling_error: "",
      points: [[Date.parse(bucket) / 1000, offset + index]],
    })).join("\n"),
  }), "default");
  expect(unsampled.series).toEqual(expected);
  expect(sampled.series.map(({ sampling, ...series }) => {
    expect(sampling?.applied).toBe(false);
    return series;
  })).toEqual(expected);
}));

test("reject malformed upstream rows before label projection", async () => {
  const row = { selected_metric_id: metric.sourceVersionId, bucket: base.from, projected_labels: {}, value: 1 };
  for (const bad of [null, { ...row, bucket: 1 }, { ...row, bucket: "2026-02-30T00:00:00Z" }, { ...row, projected_labels: [] }, { ...row, projected_labels: { region: 1 } }]) {
    await expect(executeQueryUsing(parseQueryRequest(base), dependencies({ execute: async () => JSON.stringify(bad) }), "default")).rejects.toMatchObject({ code: "upstream" });
  }
});

test("all-version execution asks the resolver for one row beyond the limit", async () => {
  const request = parseQueryRequest({ ...withSource({ version: { mode: "all" } }), timeMode: "range", bucketSeconds: undefined });
  await expect(executeQueryUsing(request, dependencies({
    resolve: async (_, __, page) => {
      expect(page).toEqual({ after: 0, size: 65 });
      return Array.from({ length: 65 }, (_, i) => ({ ...metric, version: i + 1 }));
    },
  }), "default")).rejects.toMatchObject({ code: "validation" });
});

test("sampled counts reject fractions, negative values and unsafe integers", async () => {
  const run = (kind: string, value: number) => executeQueryUsing(parseQueryRequest({
    ...withSource({ aggregation: { kind } }), downsample: { method: "lttb", maxPointsPerSeries: 1 },
  }), dependencies({
    resolve: async () => [{ ...metric, valueType: kind === "approx_distinct" ? "string" : "numeric" }],
    execute: async () => JSON.stringify({ identity: metric.sourceVersionId, labels: {}, measurement_index: 0,
      run_index: 1, run_count: 1, original_points: 1, per_run_budget: 1, effective_budget: 1, sampling_error: "",
      points: [[Date.parse(base.from) / 1000, value]] }),
  }), "default");
  for (const kind of ["count", "approx_distinct"]) {
    for (const invalid of [-1, 0.2, 2 ** 53]) await expect(run(kind, invalid)).rejects.toMatchObject({ code: "upstream" });
    expect((await run(kind, 0)).series[0]!.points[0]!.value).toBe(0);
  }
  expect((await run("avg", -0.125)).series[0]!.points[0]!.value).toBe(-0.125);
});

import { bucketMilliseconds } from "./bucket";
test("ClickHouse UTC buckets round-trip DateTime64(3) exactly", () => {
  for (const fraction of ["", ".1", ".12", ".123", ".123000"]) {
    const time = "2024-02-29T23:59:59" + fraction + "Z";
    expect(bucketMilliseconds(time)).toBe(Date.parse(time));
  }
  for (const time of ["2026-02-29T00:00:00Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00.123001Z", "2026-01-01T00:00:00+00:00"]) {
    expect(bucketMilliseconds(time)).toBeNaN();
  }
});

test("unsampled scalar and TopK series reject duplicate, reversed and misanchored buckets", async () => {
  const later = "2027-01-01T00:05:00Z";
  for (const top of [false, true]) {
    const run = (timeMode: string, buckets: string[]) => executeQueryUsing(parseQueryRequest({
      ...withSource({ aggregation: top ? { kind: "top_values", limit: 2 } : { kind: "sum" } }),
      timeMode, bucketSeconds: undefined,
    }), dependencies({
      resolve: async () => [{ ...metric, valueType: top ? "string" : "numeric" }],
      execute: async () => buckets.map(bucket => JSON.stringify({ selected_metric_id: metric.sourceVersionId,
        projected_labels: {}, bucket, value: 1, complete: 1, total: 1, top_values: [{ item: "us", count: 1, error: 0 }] })).join("\n"),
    }), "default");
    for (const buckets of [[base.from, base.from], [later, base.from]]) {
      await expect(run("series", buckets)).rejects.toMatchObject({ code: "upstream" });
    }
    for (const buckets of [[later], [base.from, later], [base.from, base.from]]) {
      await expect(run("range", buckets)).rejects.toMatchObject({ code: "upstream" });
    }
    expect((await run("range", [base.from])).series[0]!.points).toHaveLength(1);
  }
});

test("TopK validates buckets before expanding disjoint category sets", async () => {
  const run = (timeMode: string, buckets: string[]) => executeQueryUsing(parseQueryRequest({
    ...withSource({ aggregation: { kind: "top_values", limit: 1 } }), timeMode, bucketSeconds: undefined,
  }), dependencies({
    resolve: async () => [{ ...metric, valueType: "string" }],
    execute: async () => buckets.map((bucket, i) => JSON.stringify({
      selected_metric_id: metric.sourceVersionId, projected_labels: { region: "us" },
      bucket, complete: 1, total: i + 1, top_values: [{ item: String(i), count: 1, error: 0 }],
    })).join("\n"),
  }), "default");
  for (const mode of ["range", "series"]) {
    await expect(run(mode, [base.from, base.from])).rejects.toMatchObject({ code: "upstream" });
  }
  const later = "2027-01-01T00:05:00Z";
  await expect(run("series", [later, base.from])).rejects.toMatchObject({ code: "upstream" });
  expect((await run("series", [base.from, later])).series).toHaveLength(2);
});
