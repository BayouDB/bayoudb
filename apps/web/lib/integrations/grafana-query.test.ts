import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parseGrafanaQuery, executeGrafanaQuery } from "./grafana-query";
import { parseQueryRequest, QueryValidationError, type QueryRequest } from "../query/contract";
import type { QueryResponse } from "../query/types";

const namespaceId = "11111111-1111-4111-8111-111111111111", definitionId = "22222222-2222-4222-8222-222222222222";
const bounds = { from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z" };
const query = { refId: "A", namespaceId, definitionId, aggregations: [{ kind: "sum" }] };
const response = (request: QueryRequest): QueryResponse => ({ apiVersion: "v1", source: request.source.kind === "metric" ? { namespaceId, kind: "metric", definitionId } : { namespaceId, kind: "derived_metric", definitionId }, ...bounds,
  series: [1, 2].flatMap(version => (request.source.kind === "metric" && request.source.aggregation.kind === "percentiles" ? request.source.aggregation.values : [null]).map(level => ({ sourceVersionId: `${version}`, version,
    measurement: level !== null ? { kind: "percentile" as const, level } : request.source.kind === "derived_metric" ? { kind: "derived" as const } : { kind: "aggregate" as const, aggregation: "sum" as const },
    labels: { region: "us" }, points: [{ bucket: bounds.from, value: version }] }))) });

test("backend queries share dashboard builders, disable sampling and retain per-function semantics", async () => {
  const evaluation = parseGrafanaQuery({ ...bounds, excludeInProgress: true, query: { ...query, sampling: "auto", version: { mode: "all" }, bucketSeconds: "5m", offsetSeconds: "1d",
    aggregations: [{ kind: "sum", groupBy: ["region"] }, { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"], ranking: { direction: "top", limit: 2, by: "latest", percentile: 0.99 } }],
    filters: [{ label: "region", op: "in", values: ["us", "eu"] }] } });
  if (evaluation.kind !== "metric") throw new Error("metric expected");
  for (const request of evaluation.requests) {
    expect(request.downsample).toBeUndefined();
    expect(request).toMatchObject({ namespaceId, bucketSeconds: 300, offsetSeconds: 86400, excludeInProgress: true, groupBy: ["region"], source: { version: { mode: "all" } } });
  }
  expect(evaluation.requests[0]!.ranking).toBeUndefined();
  expect(evaluation.requests[1]!.ranking?.percentile).toBe(0.99);
  const { frames } = await executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: async req => response(req), executeEquation: async () => { throw new Error("unexpected"); } });
  expect(frames[0]!.meta?.custom.ranking).toBeUndefined();
  expect(frames[2]!.meta?.custom.ranking).toEqual(evaluation.requests[1]!.ranking);
  expect(frames[2]!.meta?.notices[0]!.text).toContain("Top 2");
  const labels = frames.map(frame => frame.fields.at(-1)!.labels!);
  expect(labels).toHaveLength(6);
  expect(new Set(labels.map(label => JSON.stringify(label))).size).toBe(6);
  expect(labels[0]).toEqual({ region: "us", bayou_function: "0", bayou_measurement: "sum", bayou_version: "1" });
});

test("range and derived queries ignore inactive drafts and range intervals", async () => {
  const evaluation = parseGrafanaQuery({ ...bounds, query: { ...query, sourceKind: "derived_metric", aggregations: "$inactive", equation: {}, timeMode: "range", bucketSeconds: "$unused", ranking: { direction: "bottom", by: "latest", limit: 1 } } });
  if (evaluation.kind !== "metric") throw new Error("metric expected");
  expect(evaluation.requests[0]).toMatchObject({ source: { kind: "derived_metric" }, timeMode: "range", ranking: { by: "range" } });
  expect(evaluation.requests[0]!.bucketSeconds).toBeUndefined();
  const { frames } = await executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: async req => response(req), executeEquation: async () => { throw new Error("unexpected"); } });
  expect(frames[0]!.fields).toHaveLength(1);
});

const formula = { ...query, sourceKind: "inline_equation", equation: { expression: "A / B * 100", bucketSeconds: "1m", inputs: [0, 1].map(slot => ({ slot, definitionId, version: 1, aggregation: { kind: "sum" }, groupBy: ["region"], filters: [], offsetSeconds: slot ? "1d" : undefined })) } };
test("formula evaluation uses the same compiler, offsets, gap handling and group labels", async () => {
  const evaluation = parseGrafanaQuery({ ...bounds, query: { ...formula, aggregations: "inactive" } });
  expect(evaluation.kind).toBe("equation");
  if (evaluation.kind !== "equation") return;
  expect(evaluation.request).toMatchObject({ bucketSeconds: 60, inputs: [{ slot: 0 }, { slot: 1, offsetSeconds: 86400 }] });
  expect(evaluation.request.downsample).toBeUndefined();
  const { frames } = await executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: async () => { throw new Error("unexpected"); }, executeEquation: async () => ({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId }, ...bounds, bucketSeconds: 60,
    series: [{ labels: { region: "eu" }, points: [{ bucket: bounds.from, value: 2 }, { bucket: "2026-01-01T00:03:00Z", value: 3 }] }] }) });
  expect(frames[0]!.fields[1]!.values).toEqual([2, null, 3]);
  expect(frames[0]!.fields[1]!.labels).toMatchObject({ region: "eu", bayou_function: "0" });
});

test("active variables, invalid formula/filter shapes, missing functions and invalid ranges fail closed", () => {
  for (const target of [
    { ...query, namespaceId: "$namespace" }, { ...query, filters: [{ label: "region", op: "in", values: ["$region"] }] },
    { ...query, bucketSeconds: "$interval" }, { ...query, aggregations: [] }, { ...query, aggregations: Array(12).fill({ kind: "sum" }) },
    { ...query, filters: [{ values: "bad" }] }, { ...query, sourceKind: "unknown" },
    { ...formula, equation: { ...formula.equation, expression: "A /" } },
    { ...formula, equation: { ...formula.equation, inputs: [{ ...formula.equation.inputs[0], definitionId: "$metric" }] } },
  ]) expect(() => parseGrafanaQuery({ ...bounds, query: target })).toThrow();
  expect(() => parseGrafanaQuery({ ...bounds, from: "invalid", query })).toThrow();
  expect(() => parseGrafanaQuery({ ...bounds, to: bounds.from, query })).toThrow();
});

test("empty results stay empty, errors propagate, reserved labels and combined budgets fail", async () => {
  const evaluation = parseGrafanaQuery({ ...bounds, query });
  const unexpected = async (): Promise<never> => { throw new Error("upstream unavailable"); };
  expect(await executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: async req => ({ ...response(req), series: [] }), executeEquation: unexpected })).toEqual({ frames: [] });
  await expect(executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: unexpected, executeEquation: unexpected })).rejects.toThrow("upstream unavailable");
  await expect(executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: async req => ({ ...response(req), series: [{ ...response(req).series[0]!, labels: { bayou_version: "user label" } }] }), executeEquation: unexpected })).rejects.toThrow();
  await expect(executeGrafanaQuery(evaluation, { executeAnalysis: async () => { throw new Error("unexpected analysis"); }, execute: async req => ({ ...response(req), series: Array(1001).fill(response(req).series[0]!) }), executeEquation: unexpected })).rejects.toThrow();
});

test("inactive metric projections and unfinished filter rows cannot break scheduled evaluation", () => {
  expect(() => parseGrafanaQuery({ ...bounds, query: { ...query, groupBy: ["$unused"], ranking: {},
    filters: [{ label: "$unfinished", op: "in", values: [] }] } })).not.toThrow();
});

test("analysis alert evaluation shares dashboard contracts and preserves scalar units and identity", async () => {
  const target = { refId: "A", namespaceId, sourceKind: "analysis", sampling: "auto", offsetSeconds: "$inactive", equation: "inactive",
    analysis: { operation: { kind: "trend", output: "time_to_threshold", threshold: 100 }, inputs: [{ slot: 0, definitionId, version: 1, aggregation: { kind: "avg" }, groupBy: ["region"], filters: [{ label: "$unfinished", op: "in", values: [] }] }] } };
  const evaluation = parseGrafanaQuery({ ...bounds, query: target });
  expect(evaluation.kind).toBe("analysis");
  if (evaluation.kind !== "analysis") return;
  expect(evaluation.request).not.toHaveProperty("downsample");
  const unexpected = async (): Promise<never> => { throw new Error("wrong executor"); };
  const { frames } = await executeGrafanaQuery(evaluation, { execute: unexpected, executeEquation: unexpected, executeAnalysis: async request => ({ apiVersion: "v1", source: { kind: "analysis", namespaceId }, ...bounds, operation: request.operation, timeMode: "range", unit: "s", notices: ["Estimate"], series: [{ labels: { region: "us" }, points: [{ bucket: bounds.from, value: 3600 }] }] }) });
  expect(frames[0]!.fields).toHaveLength(1);
  expect(frames[0]!.fields[0]!.config.unit).toBe("s");
  expect(frames[0]!.fields[0]!.labels).toMatchObject({ region: "us", bayou_function: "0" });
  expect(frames[0]!.meta!.notices[0]!.text).toBe("Estimate");
  expect(() => parseGrafanaQuery({ ...bounds, query: { ...target, analysis: { ...target.analysis, inputs: [{ ...target.analysis.inputs[0], definitionId: "$metric" }] } } })).toThrow();
});

test("range analysis ignores its inactive interval template in scheduled evaluation", () => {
  const target = { refId: "A", namespaceId, sourceKind: "analysis", timeMode: "range", analysis: { bucketSeconds: "$unused", operation: { kind: "slo", output: "compliance", objective: .99 },
    inputs: [0,1].map(slot => ({ slot, definitionId, version: 1, aggregation: { kind: "count" }, groupBy: [], filters: [] })) } };
  const parsed = parseGrafanaQuery({ ...bounds, query: target });
  expect(parsed.kind).toBe("analysis");
  if (parsed.kind === "analysis") expect(parsed.request.bucketSeconds).toBeUndefined();
});

test("Grafana and direct queries agree on UTC calendar bounds without normalization of invalid input", () => hegel.test(tc => {
  const year = tc.draw(gs.integers({ minValue: 2000, maxValue: 2100 }));
  const millis = tc.draw(gs.sampledFrom(["", ".1", ".01", ".001"]));
  const from = `${year}-02-28T18:00:00${millis}Z`;
  const to = `${year}-03-02T18:00:00${millis}Z`;
  const direct = (from: string, to: string) => parseQueryRequest({ from, to, namespaceId,
    source: { kind: "metric", definitionId, aggregation: { kind: "sum" } } });
  const grafana = (from: string, to: string) => parseGrafanaQuery({ from, to, query });
  const parsed = grafana(from, to);
  if (parsed.kind !== "metric") throw new Error("expected base metric");
  expect(parsed.requests.map(({ from, to }) => [Date.parse(from), Date.parse(to)]))
    .toEqual([[Date.UTC(year, 1, 28, 18, 0, 0, Number(`0${millis}`) * 1000), Date.UTC(year, 2, 2, 18, 0, 0, Number(`0${millis}`) * 1000)]]);
  expect(direct(from, to)).toMatchObject({ from, to });
  const malformed = tc.draw(gs.sampledFrom([`${year}-02-30T18:00:00${millis}Z`, from.slice(0, -1), from.slice(0, 10), `${from.slice(0, -1)}+00:00`]));
  for (const [badFrom, badTo] of [[malformed, to], [from, malformed]] as const) {
    expect(() => direct(badFrom, badTo)).toThrow(QueryValidationError);
    expect(() => grafana(badFrom, badTo)).toThrow(QueryValidationError);
  }
}));

test("top values reserves the synthetic category before executing", async () => {
  const evaluation = parseGrafanaQuery({ ...bounds, query: { ...query, aggregations: [{ kind: "top_values", limit: 3, groupBy: ["bayou_category"] }] } });
  const unexpected = async () => { throw new Error("unexpected execution"); };
  await expect(executeGrafanaQuery(evaluation, { execute: unexpected, executeAnalysis: unexpected, executeEquation: unexpected })).rejects.toMatchObject({ code: "validation", fieldErrors: { labels: expect.any(Array) } });
});

test("alert identities distinguish percentile levels with identical percentage displays", async () => {
  const values = [0.7500000000000002, 0.7500000000000003];
  const evaluation = parseGrafanaQuery({ ...bounds, query: { ...query, aggregations: [{ kind: "percentiles", values }] } });
  const unexpected = async () => { throw new Error("unexpected"); };
  const { frames } = await executeGrafanaQuery(evaluation, { execute: async req => response(req), executeAnalysis: unexpected, executeEquation: unexpected });
  expect(frames[0]!.fields.at(-1)!.name).toBe(frames[1]!.fields.at(-1)!.name);
  expect(frames.slice(0, 2).map(f => f.fields.at(-1)!.labels!.bayou_measurement)).toEqual(values.map(v => "percentile:" + v));
});

test("Grafana charges the enriched frame envelope across aggregations and stops at exhaustion", async () => {
  const plan = (kinds: string[]) => parseGrafanaQuery({ ...bounds, query: { ...query, aggregations: kinds.map(kind => ({ kind })) } });
  let calls = 0;
  const unexpected = async (): Promise<never> => { throw new Error("wrong executor"); };
  const deps = { execute: async (req: QueryRequest) => { calls++; return response(req); }, executeEquation: unexpected, executeAnalysis: unexpected };
  const pair = plan(["sum", "avg"]);
  const expected = await executeGrafanaQuery(pair, deps);
  const size = Buffer.byteLength(JSON.stringify(expected));
  expect(await executeGrafanaQuery(pair, deps, size)).toEqual(expected);
  for (const kind of ["sum", "avg"]) expect((await executeGrafanaQuery(plan([kind]), deps, size - 1)).frames.length).toBe(2);
  calls = 0;
  await expect(executeGrafanaQuery(plan(["sum", "avg", "min"]), deps, size - 1)).rejects.toMatchObject({ code: "validation" });
  expect(calls).toBe(2);
});
