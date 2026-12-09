import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { formatOffset, parseOffsetDuration, validateOffset, validOffsetSeconds, MAX_OFFSET_SECONDS } from "./offset";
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

test("decimal duration text uses exact fixed-unit arithmetic", () => hegel.test(tc => {
  const [unit, secondsPerUnit] = tc.draw(gs.sampledFrom([["s", 1], ["m", 60], ["h", 3600], ["d", 86400], ["w", 604800]] as const));
  const whole = tc.draw(gs.integers({ minValue: 0, maxValue: Math.floor(366 * 86400 / secondsPerUnit) }));
  const hundredths = tc.draw(gs.integers({ minValue: 0, maxValue: 99 }));
  const padding = tc.draw(gs.integers({ minValue: 0, maxValue: 12 }));
  const duration = `${whole}.${String(hundredths).padStart(2, "0")}${"0".repeat(padding)}${unit}`;
  const centiseconds = (whole * 100 + hundredths) * secondsPerUnit;
  if (centiseconds % 100 === 0 && centiseconds <= 366 * 86400 * 100) {
    expect(parseOffsetDuration(duration)).toBe(centiseconds / 100);
  } else {
    expect(() => parseOffsetDuration(duration)).toThrow();
  }
}));

test("formatOffset chooses the largest exactly dividing unit", () => hegel.test(tc => {
  const width = tc.draw(gs.sampledFrom([1, 60, 3600, 86400, 604800]));
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: Math.floor(MAX_OFFSET_SECONDS / width) }));
  const seconds = count * width;
  const formatted = formatOffset(seconds);
  const suffix = formatted.slice(-1);
  const magnitude = Number(formatted.slice(0, -1));
  const widths = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  const chosenWidth = widths[suffix as keyof typeof widths];
  expect(magnitude * chosenWidth).toBe(seconds);
  expect(chosenWidth).toBe(seconds === 0 ? 1 : Math.max(...Object.values(widths).filter(unit => seconds % unit === 0)));
}));

test("offset validation agrees with granularity and epoch boundaries", () => hegel.test(tc => {
  const granularity = tc.draw(gs.integers({ minValue: 2, maxValue: 600 }));
  const steps = tc.draw(gs.integers({ minValue: 0, maxValue: Math.floor(MAX_OFFSET_SECONDS / granularity) }));
  const offset = steps * granularity;
  const deltaMs = tc.draw(gs.integers({ minValue: -2, maxValue: 2 }));
  const from = new Date(offset * 1000 + deltaMs).toISOString();
  if (deltaMs >= 0) expect(() => validateOffset(offset, granularity, from)).not.toThrow();
  else expect(() => validateOffset(offset, granularity, from)).toThrow("validation");
  expect(() => validateOffset(offset + 1, granularity, new Date((offset + 5) * 1000).toISOString())).toThrow("validation");
  for (const invalid of [-offset - 1, offset + 0.5, MAX_OFFSET_SECONDS + steps + 1, String(offset)]) {
    expect(validOffsetSeconds(invalid)).toBe(false);
  }
}));

test("metric SQL binds both source bounds earlier without shifting the range anchor", () => hegel.test(tc => {
  const timeMode = tc.draw(gs.sampledFrom(["series", "range"]));
  const offsetSeconds = 30 * tc.draw(gs.integers({ minValue: 0, maxValue: Math.floor(366 * 86400 / 30) }));
  const fromMs = tc.draw(gs.integers({ minValue: offsetSeconds * 1000, maxValue: 4_000_000_000_000 }));
  const duration = tc.draw(gs.integers({ minValue: 1, maxValue: 31 * 86400_000 }));
  const sourceFrom = fromMs - offsetSeconds * 1000;
  const from = new Date(fromMs).toISOString();
  const to = new Date(fromMs + duration).toISOString();
  const request = parseQueryRequest({ ...body, from, to, offsetSeconds, timeMode });
  if (request.source.kind !== "metric") throw new Error("fixture");
  const built = buildMetricQuery({ ...request, source: request.source }, metric, "tenant");
  const bindTime = (ms: number) => new Date(ms).toISOString().slice(0, -1).replace("T", " ");
  expect(built.parameters.from?.value).toBe(bindTime(sourceFrom));
  expect(built.parameters.to?.value).toBe(bindTime(sourceFrom + duration));
  if (offsetSeconds) expect(built.parameters.display_from?.value).toBe(bindTime(fromMs));
  else expect(built.parameters.display_from).toBeUndefined();
  if (timeMode === "range") expect(built.sql).toContain(`${offsetSeconds ? "{display_from:DateTime64(3, 'UTC')}" : "{from:DateTime64(3, 'UTC')}"} AS output_bucket`);
}));

test("metric rollups filter incomplete source-time buckets before ranking or result limits", () => hegel.test(tc => {
  const offsetSeconds = 30 * tc.draw(gs.integers({ minValue: 0, maxValue: 120 }));
  const bucketSeconds = 30 * tc.draw(gs.integers({ minValue: 1, maxValue: 12 }));
  const pointLimit = tc.draw(gs.integers({ minValue: 1, maxValue: 50_000 }));
  const downsample = tc.draw(gs.booleans()) ? { method: "lttb", maxPointsPerSeries: pointLimit } : undefined;
  const rankBy = tc.draw(gs.sampledFrom([undefined, "range", "peak", "latest"]));
  const ranking = rankBy ? { direction: "top", limit: 1, by: rankBy } : undefined;
  const excludeInProgress = tc.draw(gs.booleans());
  const request = parseQueryRequest({ ...body, bucketSeconds, offsetSeconds, pointLimit, downsample, ranking, excludeInProgress });
  if (request.source.kind !== "metric") throw new Error("fixture");
  const { sql } = buildMetricQuery({ ...request, source: request.source }, metric, "tenant");
  const completion = `HAVING output_bucket + INTERVAL ${bucketSeconds - offsetSeconds} SECOND <= now64(3)`;
  if (excludeInProgress) {
    expect(sql).toContain(completion);
    const completionIndex = sql.indexOf(completion);
    const groupingIndex = sql.indexOf("GROUP BY metric_id, output_bucket, projected_labels");
    expect(groupingIndex).toBeGreaterThanOrEqual(0);
    expect(completionIndex).toBeGreaterThan(groupingIndex);
    expect(completionIndex).toBeLessThan(sql.indexOf(`LIMIT ${pointLimit + 1}`));
  } else expect(sql).not.toContain("HAVING");
}));
