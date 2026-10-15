import { expect, test } from "bun:test";
import { parseOffsetDuration, MAX_OFFSET_SECONDS } from "./offset";
import { parseQueryRequest } from "./contract";
import { parseChartEquationRequest } from "./equation-contract";
import { executeChartEquationUsing } from "./equation-service";
import { buildMetricQuery } from "./sql";
import type { ResolvedMetricVersion } from "./types";

const id = "11111111-1111-4111-8111-111111111111";
const body = { namespaceId: id, from: "2026-01-02T00:00:00Z", to: "2026-01-02T01:00:00Z", source: { kind: "metric", definitionId: id, aggregation: { kind: "sum" } } };
const metric: ResolvedMetricVersion = { definitionId: id, sourceVersionId: id, version: 1, valueType: "numeric", granularitySeconds: 30, labels: [] };
const equation = { namespaceId: id, from: body.from, to: body.to, inputs: [0, 2].map((slot) => ({ slot, definitionId: id,
  version: { mode: "number", number: 1 }, aggregation: { kind: "sum" }, groupBy: [], filters: [] })),
  formulaAst: { kind: "binary", op: "-", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 2 } } };

test("offset wire contracts reject invalid numbers rather than coercing or dropping them", () => {
  for (const offsetSeconds of [-1, 0.5, "86400", null, true, Infinity, MAX_OFFSET_SECONDS + 1]) {
    expect(() => parseQueryRequest({ ...body, offsetSeconds })).toThrow();
    expect(() => parseChartEquationRequest({ ...equation, offsetSeconds })).toThrow();
    for (const slot of [0, 2]) expect(() => parseChartEquationRequest({ ...equation,
      inputs: equation.inputs.map((input) => input.slot === slot ? { ...input, offsetSeconds } : input),
    })).toThrow();
  }
  expect(parseQueryRequest({ ...body, offsetSeconds: 0 }).offsetSeconds).toBe(0);
  expect(parseQueryRequest({ ...body, offsetSeconds: MAX_OFFSET_SECONDS }).offsetSeconds).toBe(MAX_OFFSET_SECONDS);
  expect(() => parseQueryRequest({ ...body, from: "1970-01-01T00:00:00Z", to: "1970-01-01T01:00:00Z", offsetSeconds: 1 })).toThrow();
});

test("duration text is fixed UTC seconds and rejects ambiguous calendar units", () => {
  for (const [text, seconds] of [["1d", 86400], ["1w", 604800], ["1.5h", 5400], ["30", 30], ["0", 0]] as const) expect(parseOffsetDuration(text)).toBe(seconds);
  expect(parseOffsetDuration("")).toBeUndefined();
  for (const text of ["1M", "1y", "1d 2h", "-1d", "0.1s", "367d", "NaN", "1; SELECT 1"]) expect(() => parseOffsetDuration(text)).toThrow();
});

test("base offsets bind shifted bounds and shift timestamps before rollup, preserving percentile merge", () => {
  const request = parseQueryRequest({ ...body, offsetSeconds: 30, bucketSeconds: 60,
    source: { ...body.source, aggregation: { kind: "percentiles", values: [0.99] } } });
  if (request.source.kind !== "metric") throw new Error("fixture");
  const built = buildMetricQuery({ ...request, source: request.source }, metric, "tenant");
  expect(built.parameters.from!.value).toBe("2026-01-01 23:59:30.000");
  expect(built.sql).toContain("toStartOfInterval(bucket_ts + toIntervalSecond({offset:UInt32}), INTERVAL 60 SECOND");
  expect(built.sql).toContain("WHERE bucket_ts >= {from:");
  expect(built.sql).toContain("quantilesDDMerge(0.01, 0.99)");
});

test("equation total offsets validate before executing and each shifted input remains parameterized", async () => {
  let executions = 0;
  const dependencies = { resolve: async () => [metric], execute: async () => { executions++; return ""; } };
  for (const timeMode of ["series", "range"]) {
    for (const offsetSeconds of [1, MAX_OFFSET_SECONDS]) await expect(executeChartEquationUsing(parseChartEquationRequest({ ...equation, timeMode, offsetSeconds,
      inputs: equation.inputs.map((input) => ({ ...input, offsetSeconds: 30 })),
    }), dependencies, "tenant")).rejects.toThrow();
  }
  expect(executions).toBe(0);
  await executeChartEquationUsing(parseChartEquationRequest({ ...equation, offsetSeconds: 3600,
    inputs: equation.inputs.map((input) => ({ ...input, offsetSeconds: input.slot === 2 ? 86400 : 0 })),
  }), { ...dependencies, execute: async (sql, parameters) => {
    const values = Object.values(parameters ?? {}).map(({ value }) => value);
    expect(values).toContain("2026-01-01 23:00:00.000");
    expect(values).toContain("2025-12-31 23:00:00.000");
    expect(values).toContain("90000");
    expect(sql).not.toContain("90000");
    expect(sql).toContain("LEFT JOIN input_2 ON driver.output_bucket = input_2.output_bucket");
    return "";
  } }, "tenant");
});
