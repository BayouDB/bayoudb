import { expect, test } from "bun:test";
import { addConfiguredInput, blankDerivedState, type SourceCatalog } from "./derived-authoring-model";
import { analysisGroupLabels, buildConsoleAnalysis } from "./equation-analysis";

const namespace = "00000000-0000-4000-8000-000000000001";
const catalog: SourceCatalog = [0, 1].map((index) => ({ namespaceId: namespace, definitionId: `00000000-0000-4000-8000-00000000000${index + 2}`, sourceMetricVersionId: `v${index}`, definitionName: `input${index}`, version: index + 2, isCurrent: true, valueType: "numeric", granularitySeconds: index ? 45 : 30, labels: index ? ["region"] : ["region", "service"] }));
const draft = catalog.reduce((state, source, index) => addConfiguredInput(state, { source, alias: `input${index}`, aggregation: "sum", percentileLevel: null, missingPolicy: "zero", offsetSeconds: index ? 90 : 60, filters: [{ label: "region", op: "in", values: ["us"] }] }), blankDerivedState(namespace)).draft;
const query = { fromLocal: "2026-01-01T00:00:00Z", toLocal: "2026-01-01T01:00:00Z", bucketSeconds: "90", groupBy: ["service"], filters: [] };

test("analysis pins versions, preserves local filters/offsets, and uses explicit common groups", () => {
  const request = buildConsoleAnalysis(draft, catalog, query, { kind: "correlation" }, [1, 0], ["region"], "series");
  expect(request.inputs.map((input) => [input.slot, input.version.number, input.offsetSeconds])).toEqual([[0, 3, 90], [1, 2, 60]]);
  expect(request.inputs.every((input) => JSON.stringify(input.groupBy) === '["region"]')).toBeTrue();
  expect(request.inputs[0]!.filters).toEqual(draft.inputs[1]!.filters);
  expect(request.inputs[0]).not.toHaveProperty("missingPolicy");
  expect(analysisGroupLabels(draft, catalog, [0, 1])).toEqual(["region"]);
});

test("stale selections never silently broaden the analysis", () => {
  expect(() => buildConsoleAnalysis(draft, catalog, query, { kind: "correlation" }, [0, 1], ["service"], "series")).toThrow("Remove grouping");
  expect(() => buildConsoleAnalysis(draft, catalog, query, { kind: "trend", output: "slope" }, [7], [], "series")).toThrow("Choose input A");
});

test("whole range SLO merges sources without an interval or equation grouping", () => {
  const request = buildConsoleAnalysis(draft, catalog, { ...query, bucketSeconds: "invalid" }, { kind: "slo", output: "burn_rate", objective: 0.99 }, [0, 1], [], "range");
  expect(request.timeMode).toBe("range");
  expect(request.bucketSeconds).toBeUndefined();
  expect(request.inputs.map((input) => input.groupBy)).toEqual([[], []]);
});

test("SLO rejects an arbitrary aggregate and an empty objective", () => {
  const changed = { ...draft, inputs: draft.inputs.map((input) => ({ ...input, aggregation: "avg" as const })) };
  expect(() => buildConsoleAnalysis(changed, catalog, query, { kind: "slo", output: "compliance", objective: 0.99 }, [0, 1], [], "series")).toThrow("count or sum");
  expect(() => buildConsoleAnalysis(draft, catalog, query, { kind: "slo", output: "compliance", objective: NaN }, [0, 1], [], "series")).toThrow();
});

test("trend rejects missing thresholds, short incompatible buckets, and range mode", () => {
  expect(() => buildConsoleAnalysis(draft, catalog, query, { kind: "trend", output: "time_to_threshold" }, [0], [], "series")).toThrow("threshold");
  expect(() => buildConsoleAnalysis(draft, catalog, { ...query, bucketSeconds: "30" }, { kind: "correlation" }, [0, 1], [], "series")).toThrow("multiple of 45");
  expect(() => buildConsoleAnalysis(draft, catalog, query, { kind: "trend", output: "slope" }, [0], [], "range")).toThrow("bucketed inputs");
});

test("set operations require string identity inputs but allow an omitted or blank alias", () => {
  const op = { kind: "set", output: "intersection", identityDomain: "users" } as const;
  expect(() => buildConsoleAnalysis(draft, catalog, query, op, [0, 1], [], "series")).toThrow("string metrics");
  const strings = catalog.map((source) => ({ ...source, valueType: "string" as const }));
  const counts = { ...draft, inputs: draft.inputs.map((input) => ({ ...input, aggregation: "approx_distinct" as const })) };
  expect(buildConsoleAnalysis(counts, strings, query, op, [0, 1], [], "series").operation).toEqual(op);
  for (const identityDomain of [undefined, "", "   "]) {
    expect(buildConsoleAnalysis(counts, strings, query, { ...op, identityDomain }, [0, 1], [], "series").operation).toEqual({ ...op, identityDomain: identityDomain?.trim() });
  }
});

test("single percentile and fixed offsets retain their units", () => {
  const percentiles = { ...draft, inputs: draft.inputs.map((input) => ({ ...input, aggregation: "percentile" as const, percentileLevel: 0.95 })) };
  const request = buildConsoleAnalysis(percentiles, catalog, query, { kind: "trend", output: "line" }, [0], [], "series");
  expect(request.inputs[0]!.aggregation).toEqual({ kind: "percentiles", values: [0.95] });
});

test("whole-range set stats allow the same metric with independent windows", () => {
  const source = { ...catalog[0]!, valueType: "string" as const };
  let state = blankDerivedState(namespace);
  for (const [alias, offsetSeconds] of [["current", 0], ["reference", 86400]] as const) {
    state = addConfiguredInput(state, { source, alias, offsetSeconds, aggregation: "approx_distinct", percentileLevel: null, missingPolicy: "omit", filters: [] });
  }
  for (const output of ["intersection", "intersection_ratio"] as const) {
    const request = buildConsoleAnalysis(state.draft, [source], { ...query, bucketSeconds: "invalid" }, { kind: "set", output }, [0, 1], [], "range");
    expect(request.inputs.map(input => input.definitionId)).toEqual([source.definitionId, source.definitionId]);
    expect(request.inputs.map(input => input.offsetSeconds)).toEqual([0, 86400]);
    expect(request.inputs.map(input => input.groupBy)).toEqual([[], []]);
    expect(request.bucketSeconds).toBeUndefined();
    expect(request.operation).toEqual({ kind: "set", output });
  }
});


test("trend and correlation reject string counts before requesting results", () => {
  const strings = catalog.map((source) => ({ ...source, valueType: "string" as const }));
  expect(() => buildConsoleAnalysis(draft, strings, query, { kind: "trend", output: "slope" }, [0], [], "series")).toThrow("numeric metric inputs");
});
