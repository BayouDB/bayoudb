import { describe, expect, test } from "bun:test";

import { parseQueryRequest, QueryValidationError } from "./contract";

const DEFINITION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09800";

const shared = {
  namespaceId: NAMESPACE_ID,
  from: "2027-01-01T00:00:00Z",
  to: "2027-01-02T00:00:00Z",
  groupBy: ["region"],
  filters: [{ label: "platform", op: "in", values: ["pc", "mobile"] }],
};

const valid = { ...shared, source: { kind: "metric", definitionId: DEFINITION_ID, aggregation: { kind: "sum" } } };
const derived = { ...shared, source: { kind: "derived_metric", definitionId: DEFINITION_ID } };

function metricSource(overrides: Record<string, unknown>) {
  return { ...valid, source: { ...valid.source, ...overrides } };
}

describe("query v1 contract", () => {
  test("sampling is explicit, strictly bounded and forbidden for range statistics", () => {
    for (const body of [valid, derived]) {
      expect(parseQueryRequest(body)).not.toHaveProperty("downsample");
      const downsample = { method: "lttb" as const, maxPointsPerSeries: 1000 };
      expect(parseQueryRequest({ ...body, downsample }).downsample).toEqual(downsample);
      expect(() => parseQueryRequest({ ...body, downsample, timeMode: "range" })).toThrow(QueryValidationError);
      for (const bad of [null, {}, { ...downsample, method: "avg" }, { ...downsample, extra: true },
        ...[0, -1, 1.5, "1000", Infinity, 50_001].map(maxPointsPerSeries => ({ ...downsample, maxPointsPerSeries }))]) {
        expect(() => parseQueryRequest({ ...body, downsample: bad })).toThrow(QueryValidationError);
      }
    }
  });
  test("range mode excludes bucket width and rejects unknown modes for either source kind", () => {
    for (const body of [valid, derived]) {
      expect(parseQueryRequest(body).timeMode).toBe("series");
      expect(parseQueryRequest({ ...body, timeMode: "range" }).timeMode).toBe("range");
      expect(() => parseQueryRequest({ ...body, timeMode: "range", bucketSeconds: 60 })).toThrow(QueryValidationError);
      for (const timeMode of [null, "stat", 0, {}]) expect(() => parseQueryRequest({ ...body, timeMode })).toThrow(QueryValidationError);
    }
  });

  test("normalizes defaults and percentile ordering", () => {
    const parsed = parseQueryRequest(valid);
    expect(parsed).toMatchObject({ seriesLimit: 100, pointLimit: 50_000, excludeInProgress: false });
    expect(parsed.source).toEqual({ kind: "metric", definitionId: DEFINITION_ID, version: { mode: "current" }, aggregation: { kind: "sum" } });
    expect(parseQueryRequest({ ...valid, excludeInProgress: true }).excludeInProgress).toBe(true);
    const percentiles = parseQueryRequest(metricSource({ aggregation: { kind: "percentiles", values: [0.999, 0.5, 0.99, 0.5] } })).source;
    expect(percentiles.kind === "metric" && percentiles.aggregation).toEqual({ kind: "percentiles", values: [0.5, 0.99, 0.999] });
  });

  test("carries the namespace through and refuses a request that names none", () => {
    expect(parseQueryRequest(valid).namespaceId).toBe(NAMESPACE_ID);
    expect(parseQueryRequest(derived).namespaceId).toBe(NAMESPACE_ID);
    // A definition UUID alone names neither a catalog nor the scope allowed to
    // read it, so there is nothing sensible to infer from its absence.
    for (const namespaceId of [undefined, null, "", "default", DEFINITION_ID.slice(0, -1), 7]) {
      let fields: Record<string, string[]> = {};
      try {
        parseQueryRequest({ ...valid, namespaceId });
      } catch (error) {
        fields = (error as QueryValidationError).fields;
      }
      expect(fields.namespaceId).toEqual(["must be a UUID"]);
    }
  });

  test("accepts every scalar kind and no others", () => {
    for (const kind of ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"] as const) {
      const parsed = parseQueryRequest(metricSource({ aggregation: { kind } })).source;
      expect(parsed.kind === "metric" && parsed.aggregation).toEqual({ kind });
    }
    for (const kind of ["stdev", "varianceSamp", "median", "first_value", ""]) {
      expect(() => parseQueryRequest(metricSource({ aggregation: { kind } }))).toThrow(QueryValidationError);
    }
  });

  test("accepts a derived source with current or a specific version", () => {
    expect(parseQueryRequest(derived).source).toEqual({ kind: "derived_metric", definitionId: DEFINITION_ID, version: { mode: "current" } });
    expect(parseQueryRequest({ ...derived, source: { ...derived.source, version: { mode: "number", number: 4 } } }).source)
      .toEqual({ kind: "derived_metric", definitionId: DEFINITION_ID, version: { mode: "number", number: 4 } });
  });

  test("rejects a caller aggregation on a derived source", () => {
    // The aggregates belong to the published derived version; accepting one
    // here would let a caller silently change what the number means.
    let fields: Record<string, string[]> = {};
    try {
      parseQueryRequest({ ...derived, source: { ...derived.source, aggregation: { kind: "sum" } } });
    } catch (error) {
      fields = (error as QueryValidationError).fields;
    }
    expect(fields.aggregation?.[0]).toContain("chosen by the equation");
  });

  test("rejects all-version history on a derived source", () => {
    expect(() => parseQueryRequest({ ...derived, source: { ...derived.source, version: { mode: "all" } } })).toThrow(QueryValidationError);
    expect(parseQueryRequest(metricSource({ version: { mode: "all" } })).source).toMatchObject({ version: { mode: "all" } });
  });

  test("rejects the removed flat body outright rather than reading it as a metric source", () => {
    for (const legacy of [
      { ...shared, definitionId: DEFINITION_ID, aggregation: { kind: "sum" } },
      { ...valid, definitionId: DEFINITION_ID },
      { ...valid, version: { mode: "current" } },
      { ...valid, aggregation: { kind: "sum" } },
    ]) {
      expect(() => parseQueryRequest(legacy)).toThrow(QueryValidationError);
    }
  });

  test("rejects an unknown or missing source kind", () => {
    for (const source of [undefined, null, {}, { kind: "table", definitionId: DEFINITION_ID }, { kind: "metric" }]) {
      expect(() => parseQueryRequest({ ...shared, source })).toThrow(QueryValidationError);
    }
  });

  test("rejects malformed and oversized requests", () => {
    for (const body of [
      metricSource({ definitionId: "x' OR 1=1 --" }),
      { ...valid, to: "2027-03-02T00:00:00Z" },
      { ...valid, from: "2027-02-30T00:00:00Z" },
      { ...valid, from: "2027-01-01T24:00:00Z" },
      { ...valid, bucketSeconds: 0 },
      { ...valid, bucketSeconds: 2_678_401 },
      { ...valid, groupBy: ["region", "region"] },
      { ...valid, seriesLimit: 1001 },
      { ...valid, pointLimit: 50001 },
      { ...valid, groupBy: Array.from({ length: 33 }, (_, index) => `label${index}`) },
      { ...valid, filters: Array.from({ length: 21 }, () => ({ label: "region", op: "in", values: ["us"] })) },
      { ...valid, filters: [{ label: "region", op: "in", values: [] }] },
      { ...valid, filters: [{ label: "region", op: "in", values: ["us", "us"] }] },
      { ...valid, filters: [{ label: "region", op: "in", values: Array.from({ length: 51 }, (_, index) => `r${index}`) }] },
      { ...valid, filters: [{ label: "region", op: "equals", values: ["us"] }] },
      { ...valid, filters: [{ label: "region", op: "in", value: "us" }] },
      metricSource({ aggregation: { kind: "percentiles", values: Array(9).fill(0.5) } }),
      { ...valid, excludeInProgress: "yes" },
      { ...valid, excludeInProgress: 1 },
    ]) expect(() => parseQueryRequest(body)).toThrow(QueryValidationError);
  });
});


test("ranking contract rejects ambiguous percentile scores, invalid counts, and incompatible limits", () => {
  const ranking = { direction: "top", limit: 10, by: "range" } as const;
  for (const body of [valid, derived]) {
    expect(parseQueryRequest({ ...body, ranking }).ranking).toEqual(ranking);
    for (const bad of [null, {}, { ...ranking, direction: ["top"] }, { ...ranking, by: ["range"] }, { ...ranking, limit: "10" }, { ...ranking, limit: 0 }, { ...ranking, limit: 1001 },
      { ...ranking, limit: 1.5 }, { ...ranking, direction: "head" }, { ...ranking, by: "avg" }, { ...ranking, extra: true }, { ...ranking, percentile: 0.99 }]) {
      expect(() => parseQueryRequest({ ...body, ranking: bad })).toThrow(QueryValidationError);
    }
    expect(() => parseQueryRequest({ ...body, ranking, seriesLimit: 5 })).toThrow(QueryValidationError);
    expect(() => parseQueryRequest({ ...body, ranking: { ...ranking, by: "peak" }, timeMode: "range" })).toThrow(QueryValidationError);
  }
  const percentiles = metricSource({ aggregation: { kind: "percentiles", values: [0.5, 0.99] } });
  expect(() => parseQueryRequest({ ...percentiles, ranking })).toThrow(QueryValidationError);
  expect(() => parseQueryRequest({ ...percentiles, ranking: { ...ranking, percentile: 0.95 } })).toThrow(QueryValidationError);
  expect(parseQueryRequest({ ...percentiles, ranking: { ...ranking, percentile: 0.99 } }).ranking?.percentile).toBe(0.99);
  expect(() => parseQueryRequest({ ...percentiles, ranking: { ...ranking, percentile: 0.99 }, seriesLimit: 15 })).toThrow(QueryValidationError);
});
