import { describe, expect, test } from "bun:test";

import { parseQueryRequest, QueryValidationError } from "./contract";

const valid = {
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  from: "2027-01-01T00:00:00Z",
  to: "2027-01-02T00:00:00Z",
  aggregation: { kind: "sum" },
  groupBy: ["region"],
  filters: [{ label: "platform", op: "in", values: ["pc", "mobile"] }],
};

describe("query v1 contract", () => {
  test("normalizes defaults and percentile ordering", () => {
    expect(parseQueryRequest(valid)).toMatchObject({ version: { mode: "current" }, seriesLimit: 100, pointLimit: 50_000, excludeInProgress: false });
    expect(parseQueryRequest({ ...valid, excludeInProgress: true }).excludeInProgress).toBe(true);
    expect(parseQueryRequest({ ...valid, aggregation: { kind: "percentiles", values: [0.999, 0.5, 0.99, 0.5] } }).aggregation)
      .toEqual({ kind: "percentiles", values: [0.5, 0.99, 0.999] });
  });

  test("accepts every scalar kind and no others", () => {
    for (const kind of ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"] as const) {
      expect(parseQueryRequest({ ...valid, aggregation: { kind } }).aggregation).toEqual({ kind });
    }
    for (const kind of ["stdev", "varianceSamp", "median", "first_value", ""]) {
      expect(() => parseQueryRequest({ ...valid, aggregation: { kind } })).toThrow(QueryValidationError);
    }
  });

  test("rejects malformed and oversized requests", () => {
    for (const body of [
      { ...valid, definitionId: "x' OR 1=1 --" },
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
      { ...valid, aggregation: { kind: "percentiles", values: Array(9).fill(0.5) } },
      { ...valid, excludeInProgress: "yes" },
      { ...valid, excludeInProgress: 1 },
    ]) expect(() => parseQueryRequest(body)).toThrow(QueryValidationError);
  });
});
