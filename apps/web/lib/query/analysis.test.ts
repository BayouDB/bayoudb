import { expect, test } from "bun:test";
import { parseAnalysisRequest } from "./analysis-contract";
import { executeAnalysisUsing } from "./analysis-service";
import { DERIVED_CLICKHOUSE_BUDGET } from "../clickhouse/client";
import type { ResolvedMetricVersion } from "./types";

const namespaceId = "11111111-1111-4111-8111-111111111111";
const definitionId = "22222222-2222-4222-8222-222222222222";
const metric: ResolvedMetricVersion = { definitionId, sourceVersionId: "33333333-3333-4333-8333-333333333333", version: 1, valueType: "numeric", granularitySeconds: 30, labels: [{ name: "region", path: "region" }] };
const input = (slot = 0) => ({ slot, definitionId, version: { mode: "number", number: 1 }, aggregation: { kind: "avg" }, filters: [], groupBy: ["region"] });
const body = { namespaceId, from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z", operation: { kind: "trend", output: "slope" }, inputs: [input()] };

test("analysis rejects ambiguous, non-scalar, unpinned, and sampled requests", () => {
  expect(parseAnalysisRequest(body).inputs[0]!.version).toEqual({ mode: "number", number: 1 });
  for (const change of [
    { inputs: [] }, { inputs: [input(), input(1)] }, { inputs: [{ ...input(), slot: 1 }] },
    { inputs: [{ ...input(), version: { mode: "current" } }] }, { inputs: [{ ...input(), groupBy: undefined }] },
    { inputs: [{ ...input(), aggregation: { kind: "top_values", limit: 2 } }] },
    { inputs: [{ ...input(), aggregation: { kind: "percentiles", values: [.5, .99] } }] },
    { downsample: { method: "lttb", maxPointsPerSeries: 20 } }, { ranking: {} }, { offsetSeconds: 30 },
    { timeMode: "range" }, { pointLimit: 50_001 }, { operation: { kind: "trend", output: "time_to_threshold" } },
    { operation: { kind: "trend", output: "line", threshold: 20 } },
    { operation: { kind: "correlation" }, inputs: [input(), { ...input(1), groupBy: [] }] },
    { operation: { kind: "slo", output: "compliance", objective: 1 }, inputs: [input(), input(1)] },
    { operation: { kind: "slo", output: "compliance", objective: .99 }, inputs: [input(), input(1)] },
    { operation: { kind: "set", output: "union" }, inputs: [input(), input(1)] },
  ]) expect(() => parseAnalysisRequest({ ...body, ...change })).toThrow();
});

test("set identity aliases are optional descriptive metadata", () => {
  const inputs = [0, 1].map(slot => ({ ...input(slot), aggregation: { kind: "approx_distinct" } }));
  for (const output of ["union", "intersection", "difference", "jaccard", "intersection_ratio"] as const) {
    const operation = { kind: "set", output } as const;
    expect(parseAnalysisRequest({ ...body, inputs, operation }).operation).toEqual(operation);
    for (const identityDomain of ["", "   ", " Players ", "a".repeat(128)]) {
      expect(parseAnalysisRequest({ ...body, inputs, operation: { ...operation, identityDomain } }).operation)
        .toEqual({ ...operation, identityDomain: identityDomain.trim() });
    }
    for (const identityDomain of [null, 42, "a".repeat(129)]) {
      expect(() => parseAnalysisRequest({ ...body, inputs, operation: { ...operation, identityDomain } })).toThrow();
    }
  }
});

test("analysis resolves pins in namespace and uses one tenant-filtered bounded statement at common grain", async () => {
  const request = parseAnalysisRequest({ ...body, operation: { kind: "correlation" }, inputs: [input(), input(1)] });
  let reads = 0, executions = 0;
  const result = await executeAnalysisUsing(request, {
    resolve: async (namespace, source) => { expect(namespace).toBe(namespaceId); expect(source.version).toEqual({ mode: "number", number: 1 }); return [{ ...metric, granularitySeconds: reads++ ? 45 : 30 }]; },
    execute: async (sql, parameters, _, budget) => {
      executions++;
      expect(budget).toEqual(DERIVED_CLICKHOUSE_BUDGET);
      expect(sql).toContain("INTERVAL 90 SECOND");
      expect(sql).toContain("corrStable");
      expect(sql).not.toContain(metric.sourceVersionId);
      expect(parameters!.i0_tenant!.value).toBe("tenant-a");
      expect(parameters!.i1_tenant!.value).toBe("tenant-a");
      return JSON.stringify({ bucket: body.from, labels: { region: "us" }, value: .9, complete: 1, invalid: 0 });
    },
  }, "tenant-a");
  expect(executions).toBe(1);
  expect(result.timeMode).toBe("range");
  expect(result.series[0]!.points[0]!.value).toBe(.9);
});

test("analysis rejects incompatible metadata before execution and checks result validity and budgets", async () => {
  const request = parseAnalysisRequest(body);
  let executions = 0;
  const execute = async () => { executions++; return ""; };
  for (const resolved of [[], [{ ...metric, valueType: "string" as const }], [{ ...metric, labels: [] }], [{ ...metric, version: 2 }], [{ ...metric, granularitySeconds: 0 }]]) {
    await expect(executeAnalysisUsing(request, { resolve: async () => resolved, execute }, "default")).rejects.toThrow();
  }
  expect(executions).toBe(0);
  const row = { labels: { region: "us" }, bucket: body.from, value: 1, complete: 1, invalid: 0 };
  await expect(executeAnalysisUsing(request, {
    resolve: async () => [metric],
    execute: async () => JSON.stringify({ ...row, bucket: "2026-02-30T00:00:00Z" }),
  }, "default")).rejects.toMatchObject({ code: "upstream" });
  for (const invalid of [{ ...row, complete: 0 }, { ...row, invalid: 1 }, { ...row, value: null }, { ...row, value: "NaN" }, { ...row, labels: { region: 1 } }, { ...row, bucket: "invalid" }]) {
    await expect(executeAnalysisUsing(request, { resolve: async () => [metric], execute: async () => JSON.stringify(invalid) }, "default")).rejects.toThrow();
  }
  await expect(executeAnalysisUsing({ ...request, pointLimit: 1 }, { resolve: async () => [metric], execute: async () => `${JSON.stringify(row)}\n${JSON.stringify(row)}` }, "default")).rejects.toThrow();
  expect((await executeAnalysisUsing(request, { resolve: async () => [metric], execute }, "default")).series).toEqual([]);
});

test("TopK validates its candidate budget and refuses ranking or sampling", async () => {
  const { parseQueryRequest } = await import("./contract");
  const source = { kind: "metric", definitionId, aggregation: { kind: "top_values", limit: 5 } };
  const request = { namespaceId, from: body.from, to: body.to, source };
  expect(parseQueryRequest(request).source).toMatchObject(source);
  for (const limit of [undefined,0,-1,21,1.5,"5"]) expect(() => parseQueryRequest({ ...request, source: { ...source, aggregation: { kind: "top_values", limit } } })).toThrow();
  expect(() => parseQueryRequest({ ...request, ranking: { direction: "top", limit: 1, by: "range" } })).toThrow();
  expect(() => parseQueryRequest({ ...request, downsample: { method: "lttb", maxPointsPerSeries: 10 } })).toThrow();
});

test("set cardinalities require safe integers while ratios preserve fractions", async () => {
  const inputs = [0, 1].map(slot => ({ ...input(slot), aggregation: { kind: "approx_distinct" } }));
  const read = (output: string, value: string | number) => executeAnalysisUsing(parseAnalysisRequest({ ...body, inputs, operation: { kind: "set", output } }), {
    resolve: async () => [{ ...metric, valueType: "string" }],
    execute: async () => JSON.stringify({ bucket: body.from, labels: { region: "us" }, value, complete: 1, invalid: 0 }),
  }, "default");
  for (const output of ["union", "intersection", "difference"]) {
    expect((await read(output, "9007199254740991")).series[0]!.points[0]!.value).toBe(Number.MAX_SAFE_INTEGER);
    for (const invalid of ["9007199254740993", "-1", "1.0000000000000001", -1, 0.5]) {
      await expect(read(output, invalid)).rejects.toMatchObject({ code: "upstream" });
    }
  }
  for (const output of ["jaccard", "intersection_ratio"]) {
    expect((await read(output, "0.125")).series[0]!.points[0]!.value).toBe(0.125);
  }
});

test("range union ignores the order of source granularities above the series ceiling", async () => {
  const other = "44444444-4444-4444-8444-444444444444";
  for (const ids of [[definitionId, other], [other, definitionId]]) {
    const request = parseAnalysisRequest({ ...body, timeMode: "range", operation: {kind: "set", output: "union"},
      inputs: ids.map((id, slot) => ({ ...input(slot), definitionId: id, aggregation: { kind: "approx_distinct" } })) });
    const result = await executeAnalysisUsing(request, {
      resolve: async (_, source) => [{ ...metric, valueType: "string", definitionId: source.definitionId,
        granularitySeconds: source.definitionId === other ? 32 * 86400 : 86400 }],
      execute: async () => "",
    }, "default");
    expect(result.bucketSeconds).toBeUndefined();
    expect(result.series).toEqual([]);
  }
});
