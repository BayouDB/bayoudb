import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parseChartEquationRequest, type ChartEquationInput } from "./equation-contract";
import { executeChartEquationUsing } from "./equation-service";
import type { DerivedFormulaNode } from "../db/metadata-types";
import { DERIVED_CLICKHOUSE_BUDGET } from "../clickhouse/client";
import type { ResolvedMetricVersion } from "./types";

const namespaceId = "11111111-1111-4111-8111-111111111111";
const definitionId = "22222222-2222-4222-8222-222222222222";
const sourceVersionId = "33333333-3333-4333-8333-333333333333";
const input = (slot: number): ChartEquationInput => ({ slot, definitionId, version: { mode: "number", number: 2 }, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] });
const body = () => ({
  namespaceId, from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z",
  inputs: [input(0), input(2)],
  formulaAst: { kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 2 } },
});
const metric: ResolvedMetricVersion = { definitionId, sourceVersionId, version: 2, valueType: "numeric", granularitySeconds: 30, labels: [{ name: "region", path: "region" }] };

test("range equations pass the mode to each input and omit an output interval", async () => {
  const request = parseChartEquationRequest({ ...body(), timeMode: "range" });
  expect(() => parseChartEquationRequest({ ...body(), timeMode: "range", bucketSeconds: 30 })).toThrow();
  const result = await executeChartEquationUsing(request, {
    resolve: async () => [metric],
    execute: async (sql) => {
      expect(sql).not.toContain("toStartOfInterval");
      return JSON.stringify({ bucket: request.from, labels: {}, value: 1 });
    },
  }, "default");
  expect(result).not.toHaveProperty("bucketSeconds");
  expect(result.series).toHaveLength(1);
});

test("chart equation transport pins inputs and rejects unsupported semantics before storage", () => {
  expect(parseChartEquationRequest(body()).inputs.map((input) => input.slot)).toEqual([0, 2]);
  for (const change of [
    { inputs: [] }, { inputs: [input(0), input(0)] }, { inputs: [input(4)] },
    { inputs: Array.from({ length: 5 }, (_, slot) => input(slot)) },
    { inputs: [{ ...input(0), version: { mode: "all" } }] },
    { inputs: [{ ...input(0), version: { mode: "current" } }] },
    { inputs: [{ ...input(0), kind: "derived_metric" }] },
    { inputs: [{ ...input(0), aggregation: { kind: "percentiles", values: [0.5, 0.99] } }] },
    { inputs: [{ ...input(0), filters: [{ label: "region", op: "in", values: [] }] }] },
    { filters: [] }, { source: { kind: "derived_metric" } },
    { formulaAst: { kind: "input", slot: 0 } },
    { formulaAst: { kind: "input", slot: 1 } },
    { formulaAst: { kind: "constant", value: Infinity } },
    { formulaAst: { kind: "binary", op: "toString", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 2 } } },
    { formulaAst: { kind: "sql", value: "SELECT 1" } },
    { formulaAst: null },
    { bucketSeconds: -1 }, { pointLimit: 50_001 }, { namespaceId: "missing" },
  ]) expect(() => parseChartEquationRequest({ ...body(), ...change })).toThrow();
  let tree: unknown = { kind: "input", slot: 0 };
  for (let i = 0; i < 65; i++) tree = { kind: "negate", operand: tree };
  expect(() => parseChartEquationRequest({ ...body(), formulaAst: tree })).toThrow("validation");
});

test("chart equations use namespace-scoped pinned resolution and one bounded statement", async () => {
  const request = parseChartEquationRequest(body());
  const resolutions: unknown[] = [];
  let executions = 0;
  let statement = "";
  let bindings: unknown;
  let budgetUsed: unknown;
  const result = await executeChartEquationUsing(request, {
    resolve: async (namespace, source) => { resolutions.push([namespace, source]); return [{ ...metric, granularitySeconds: resolutions.length === 1 ? 30 : 45 }]; },
    execute: async (sql, parameters, _bytes, budget) => {
      executions++;
      statement = sql;
      bindings = parameters;
      budgetUsed = { budget, maximumBytes: _bytes };
      return JSON.stringify({ bucket: request.from, labels: { region: "us" }, value: 0.25 });
    },
  }, "test-tenant");
  expect(executions).toBe(1);
  expect(budgetUsed).toEqual({ budget: DERIVED_CLICKHOUSE_BUDGET, maximumBytes: undefined });
  expect(statement).toContain("LEFT JOIN");
  expect(statement).toContain("nullIf");
  expect(statement).toContain("90");
  expect(statement).not.toContain(sourceVersionId);
  expect(JSON.stringify(bindings)).toContain("test-tenant");
  expect(resolutions).toEqual([0, 2].map(() => [namespaceId, { definitionId, version: { mode: "number", number: 2 } }]));
  expect(result.source).toEqual({ namespaceId, kind: "inline_equation" });
  expect(result.series).toEqual([{ labels: { region: "us" }, points: [{ bucket: "2026-01-01T00:00:00.000Z", value: 0.25 }] }]);
});

test("missing sources, undeclared splits, unsupported aggregates and incompatible intervals never execute", async () => {
  let executions = 0;
  const execute = async () => { executions++; return ""; };
  for (const resolved of [[], [{ ...metric, labels: [] }], [{ ...metric, valueType: "string" as const }], [{ ...metric, version: 3 }], [{ ...metric, granularitySeconds: 0 }]]) {
    await expect(executeChartEquationUsing(parseChartEquationRequest(body()), { resolve: async () => resolved, execute }, "default")).rejects.toThrow();
  }
  await expect(executeChartEquationUsing(parseChartEquationRequest({ ...body(), bucketSeconds: 31 }), { resolve: async () => [metric], execute }, "default")).rejects.toThrow();
  expect(executions).toBe(0);
});

test("grouping is explicit per input and later inputs cannot introduce dimensions", () => {
  for (const groupBy of [undefined, null, "region", [1], [""], ["region", "region"], Array.from({ length: 33 }, (_, i) => `label_${i}`)]) {
    expect(() => parseChartEquationRequest({ ...body(), inputs: [{ ...input(0), groupBy }, input(2)] })).toThrow();
  }
  expect(() => parseChartEquationRequest({ ...body(), groupBy: ["region"] })).toThrow();
  expect(() => parseChartEquationRequest({ ...body(), inputs: [input(0), { ...input(2), groupBy: ["platform"] }] })).toThrow();
  expect(() => parseChartEquationRequest({ ...body(), inputs: [{ ...input(0), groupBy: [] }, input(2)] })).toThrow();
  expect(parseChartEquationRequest({ ...body(), inputs: [input(0), { ...input(2), groupBy: [] }] }).inputs[1]!.groupBy).toEqual([]);
});

test("global totals need no base labels and join the first array input by bucket, regardless of slot", async () => {
  const request = parseChartEquationRequest({ ...body(), inputs: [input(2), { ...input(0), groupBy: [] }] });
  let resolutions = 0;
  let executions = 0;
  await executeChartEquationUsing(request, {
    resolve: async () => [{ ...metric, labels: resolutions++ === 0 ? metric.labels : [] }],
    execute: async (sql) => {
      executions++;
      expect(sql).toContain("FROM input_2 AS driver");
      expect(sql).toContain("LEFT JOIN input_0 ON driver.output_bucket = input_0.output_bucket\n");
      expect(sql).toContain("GROUP BY output_bucket\n");
      expect(sql).toContain("GROUP BY output_bucket, d_0\n");
      return "";
    },
  }, "default");
  expect(executions).toBe(1);
});

test("partial totals merge distinct states at their own grain and keep filters local", async () => {
  const request = parseChartEquationRequest({ ...body(), inputs: [
    { ...input(0), groupBy: ["region", "platform"], aggregation: { kind: "approx_distinct" } },
    { ...input(2), groupBy: ["region"], aggregation: { kind: "approx_distinct" }, filters: [{ label: "platform", op: "in", values: ["web"] }] },
  ] });
  await executeChartEquationUsing(request, {
    resolve: async () => [{ ...metric, valueType: "string", labels: [...metric.labels, { name: "platform", path: "platform" }] }],
    execute: async (sql) => {
      const [numerator, denominator] = sql.split("input_2 AS (");
      expect(numerator).toContain("uniqCombinedMerge(14)(str_uniq)");
      expect(numerator).toContain("GROUP BY output_bucket, d_0, d_1");
      expect(numerator).not.toContain("mapContains");
      expect(denominator).toContain("uniqCombinedMerge(14)(str_uniq)");
      expect(denominator).toContain("GROUP BY output_bucket, d_0\n");
      expect(denominator).toContain("mapContains");
      expect(sql).toContain("LEFT JOIN input_2 ON driver.output_bucket = input_2.output_bucket AND driver.d_0 = input_2.d_0\n");
      return "";
    },
  }, "default");
  // Even a total's filters must exist on that input's own version.
  await expect(executeChartEquationUsing({ ...request, inputs: request.inputs.map((input) => ({ ...input, groupBy: [] })) }, {
    resolve: async () => [{ ...metric, valueType: "string", labels: [] }], execute: async () => { throw new Error("must not execute"); },
  }, "default")).rejects.toThrow("validation");
});

test("one-input equations, empty results and limits reuse stored-equation result validation", async () => {
  const request = parseChartEquationRequest({ ...body(), inputs: [input(0)], formulaAst: { kind: "input", slot: 0 } });
  const empty = await executeChartEquationUsing(request, { resolve: async () => [metric], execute: async (sql) => { expect(sql).not.toContain("LEFT JOIN"); return ""; } }, "default");
  expect(empty.series).toEqual([]);
  await expect(executeChartEquationUsing({ ...request, pointLimit: 1 }, { resolve: async () => [metric], execute: async () => [1, 2].map((value) => JSON.stringify({ bucket: request.from, labels: {}, value })).join("\n") }, "default")).rejects.toThrow();
});


test("equations rank outputs even when inputs are percentiles and reject input-local ranking", () => {
  const ranking = { direction: "bottom", limit: 5, by: "peak" } as const;
  const request = { ...body(), ranking, inputs: [{ ...input(0), aggregation: { kind: "percentiles", values: [0.99] } }, input(2)] };
  expect(parseChartEquationRequest(request).ranking).toEqual(ranking);
  expect(parseChartEquationRequest(request).inputs[0]).not.toHaveProperty("ranking");
  expect(() => parseChartEquationRequest({ ...request, ranking: { ...ranking, percentile: 0.99 } })).toThrow();
  expect(() => parseChartEquationRequest({ ...body(), inputs: [{ ...input(0), ranking }, input(2)] })).toThrow();
});

test("chart grouping uses the first array input, not its slot, and keeps projections local", () => hegel.test(tc => {
  const slots = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 3 }), { minSize: 2, maxSize: 4, unique: true }));
  const labels = tc.draw(gs.arrays(gs.sampledFrom(["region", "platform", "team"]), { maxSize: 3, unique: true }));
  const inputs = slots.map((slot, i) => ({ ...input(slot), groupBy: i === 0 ? labels : tc.draw(gs.subsequences(labels)) }));
  const formulaAst = slots.slice(1).reduce<DerivedFormulaNode>(
    (left, slot) => ({ kind: "binary", op: "+", left, right: { kind: "input", slot } }), { kind: "input", slot: slots[0]! },
  );
  const shape = { ...body(), inputs, formulaAst };
  expect(parseChartEquationRequest(shape).inputs).toEqual(inputs);
  const invalidIndex = tc.draw(gs.integers({ minValue: 1, maxValue: slots.length - 1 }));
  const invalid = inputs.map((item, i) => i === invalidIndex ? { ...item, groupBy: [...item.groupBy, "extra"] } : item);
  expect(() => parseChartEquationRequest({ ...shape, inputs: invalid })).toThrow("validation");
  expect(() => parseChartEquationRequest({ ...shape, formulaAst: { kind: "input", slot: slots[0] } })).toThrow("validation");
}));
