import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { QueryValidationError } from "../../web/lib/query/contract";
import { buildAnalysisApiRequest, analysisResponseToFrames } from "../src/analysis";
import { BayouTemplating } from "../src/templating";
import { templateService } from "./template-service";
import { responseToFrames } from "../src/mapping";
import { buildApiRequest } from "../src/contract";
import type { BayouQuery } from "../src/types";
const namespaceId = "11111111-1111-4111-8111-111111111111", definitionId = "22222222-2222-4222-8222-222222222222";
const from = new Date("2026-01-01T00:00:00Z"), to = new Date("2026-01-01T01:00:00Z");
const target: BayouQuery = { refId: "A", namespaceId, sourceKind: "analysis", sampling: "auto", offsetSeconds: "$inactive",
  analysis: { operation: { kind: "slo", output: "burn_rate", objective: .99 }, bucketSeconds: "$interval",
    inputs: [0,1].map(slot => ({ slot, definitionId, version: 1, aggregation: { kind: "count" }, groupBy: ["$split"], filters: [{ label: "region", op: "in", values: ["$region"] }], ...(slot ? { offsetSeconds: "$offset" } : {}) })) } };
test("analysis templates survive persistence, resolve per input, and produce unsampled pinned requests", () => {
  const resolved = new BayouTemplating(templateService({ interval: "1m", region: ["us", "eu"], offset: "1d", split: "region" })).query(target);
  const request = buildAnalysisApiRequest(resolved, from, to, true);
  expect(request).toMatchObject({ bucketSeconds: 60, excludeInProgress: true, operation: target.analysis!.operation });
  expect(request.inputs[1]).toMatchObject({ offsetSeconds: 86400, groupBy: ["region"], version: { mode: "number", number: 1 }, filters: [{ values: ["us", "eu"] }] });
  expect(request).not.toHaveProperty("downsample");
  expect(target.analysis!.bucketSeconds).toBe("$interval");
  expect(target.analysis!.inputs[1]!.offsetSeconds).toBe("$offset");
});
test("analysis frames honor response shape, units, notices and sparse gaps", () => {
  const response = { apiVersion: "v1" as const, source: { kind: "analysis" as const, namespaceId }, operation: target.analysis!.operation,
    from: from.toISOString(), to: to.toISOString(), timeMode: "range" as const, unit: "percentunit", notices: ["Approximate"],
    series: [{ labels: { region: "us" }, points: [{ bucket: from.toISOString(), value: .75 }] }] };
  const scalar = analysisResponseToFrames(response, target)[0]!;
  expect(scalar.fields).toHaveLength(1);
  expect(scalar.fields[0]).toMatchObject({ type: "number", config: { unit: "percentunit" }, labels: { region: "us" }, values: [.75] });
  expect(scalar.meta!.notices[0]!.text).toBe("Approximate");
  const line = analysisResponseToFrames({ ...response, timeMode: "series", bucketSeconds: 60, series: [{ labels: {}, points: [{ bucket: from.toISOString(), value: 1 }, { bucket: "2026-01-01T00:03:00Z", value: 2 }] }] }, target)[0]!;
  expect(line.fields[1]!.values).toEqual([1,null,2]);
});

test("whole-range set stats keep independent offsets and ignore an inactive bucket variable", () => {
  for (const output of ["intersection", "intersection_ratio"] as const) {
    const query: BayouQuery = { ...target, timeMode: "range", analysis: { ...target.analysis!, operation: { kind: "set", output },
      inputs: [0, 1].map(slot => ({ slot, definitionId, version: 1, aggregation: { kind: "approx_distinct" }, groupBy: [], filters: [], offsetSeconds: slot ? "1d" : "0s" })) } };
    const request = buildAnalysisApiRequest(query, from, to);
    expect(request.timeMode).toBe("range");
    expect(request.bucketSeconds).toBeUndefined();
    expect(request.inputs.map(input => input.offsetSeconds)).toEqual([0, 86400]);
    expect(request.operation).toEqual({ kind: "set", output });
  }
});
test("TopK disables sampling and carries category identity, bounds and missing membership to Grafana", () => {
  const aggregation = { kind: "top_values" as const, limit: 5, groupBy: ["region"] };
  expect(buildApiRequest({ refId: "A", namespaceId, definitionId, sampling: "auto" }, aggregation, from, to, false, 100)).not.toHaveProperty("downsample");
  const frame = responseToFrames({ apiVersion: "v1", source: { namespaceId, kind: "metric", definitionId }, from: from.toISOString(), to: to.toISOString(),
    series: [{ sourceVersionId: definitionId, version: 1, labels: { region: "us" }, measurement: { kind: "top_values", value: "GET /search" }, points: [
      { bucket: from.toISOString(), value: 100, estimate: { error: 5, total: 500 } },
      { bucket: "2026-01-01T00:03:00Z", value: 120, breakBefore: true, estimate: { error: 8, total: 600 } },
    ] }] }, "A")[0]!;
  expect(frame.fields[1]!.labels).toEqual({ region: "us", bayou_category: "GET /search" });
  expect(frame.fields[1]!.values).toEqual([100,null,120]);
  expect(frame.meta!.custom.estimates).toEqual([{ bucket: from.toISOString(), error: 5, total: 500 }, { bucket: "2026-01-01T00:03:00Z", error: 8, total: 600 }]);
});

test("saved analysis equations retain units and approximation notices in catalog frames", () => {
  const frame = responseToFrames({ apiVersion: "v1", source: { namespaceId, kind: "derived_metric", definitionId },
    from: from.toISOString(), to: to.toISOString(), unit: "percentunit", notices: ["Approximate set cardinality"],
    series: [{ sourceVersionId: definitionId, version: 1, measurement: { kind: "derived" }, labels: { region: "us" }, points: [{ bucket: from.toISOString(), value: .5 }] }] }, "A", "range")[0]!;
  expect(frame.fields).toHaveLength(1);
  expect(frame.fields[0]!.config.unit).toBe("percentunit");
  expect(frame.fields[0]!.values).toEqual([.5]);
  expect(frame.meta!.notices[0]!.text).toContain("Approximate");
});

test("analysis rejects wrong input counts and range mode for operations requiring bucketed inputs", () =>
  hegel.test(tc => {
    const operation = tc.draw(gs.sampledFrom([
      { kind: "trend", output: "slope" }, { kind: "correlation" }, { kind: "slo", output: "compliance", objective: .95 },
      { kind: "set", output: "intersection_ratio" },
    ] as const));
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
    const range = tc.draw(gs.booleans());
    const aggregation = { kind: operation.kind === "set" ? "approx_distinct" as const : "count" as const };
    const inputs = Array.from({ length: count }, (_, slot) => ({ slot, definitionId, version: slot + 1, aggregation, filters: [], groupBy: [] }));
    const requested: BayouQuery = { refId: "A", namespaceId, sourceKind: "analysis", timeMode: range ? "range" : "series",
      analysis: { operation, inputs, bucketSeconds: range ? "$unused" : "2m" } };
    const requiredCount = operation.kind === "trend" ? 1 : 2;
    const invalidMode = range && (operation.kind === "trend" || operation.kind === "correlation");
    if (count === requiredCount && !invalidMode) {
      const request = buildAnalysisApiRequest(requested, from, to);
      expect(request.operation).toEqual(operation);
      expect(request.timeMode).toBe(requested.timeMode!);
      expect(request.bucketSeconds).toEqual(range ? undefined : 120);
      expect(request.inputs).toEqual(inputs.map(({ version, ...input }) => ({ ...input, version: { mode: "number", number: version } })));
    } else {
      expect(() => buildAnalysisApiRequest(requested, from, to)).toThrow(QueryValidationError);
      try {
        buildAnalysisApiRequest(requested, from, to);
      } catch (error) {
        expect((error as QueryValidationError).fields).toHaveProperty(count === requiredCount ? "timeMode" : "inputs");
      }
    }
  }));
