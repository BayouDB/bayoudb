import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parseQueryRequest } from "../../web/lib/query/contract";
import { buildApiRequest, buildDerivedApiRequest, isConfiguredTarget, metadataProxyPath, queryProxyPath, targetAggregations } from "../src/contract";
import type { BayouFunction, BayouQuery } from "../src/types";

const namespaceId = "11111111-1111-4111-8111-111111111111";
const definitionId = "22222222-2222-4222-8222-222222222222";
const from = new Date("2026-01-01"), to = new Date("2026-01-02");
const scalarKinds = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"] as const;

test("metadata paths preserve UID and optional query parameter boundaries", () =>
  hegel.test(tc => {
    const literal = gs.text({ alphabet: "az/=?%# +&é中\n\0", maxSize: 32 });
    const uid = tc.draw(literal);
    const scope = tc.draw(gs.record({ namespaceId: gs.oneOf(literal, gs.just(undefined)), definitionId: gs.oneOf(literal, gs.just(undefined)), kind: gs.oneOf(gs.sampledFrom(["metric", "derived_metric"] as const), gs.just(undefined)) }));
    const base = new URL(queryProxyPath(uid), "https://grafana.test");
    const url = new URL(metadataProxyPath(uid, scope), base);
    expect(base.pathname.split("/").slice(1).map(decodeURIComponent)).toEqual(["api", "datasources", "proxy", "uid", uid, "bayou", "api", "query", "v1"]);
    expect(url.pathname).toBe(`${base.pathname}/metadata`);
    expect(Object.fromEntries(url.searchParams)).toEqual(Object.fromEntries(Object.entries(scope).filter((entry): entry is [string, string] => entry[1] !== undefined)));
    expect(url.hash).toBe("");
  }));

test("catalog requests serialize each source's own grouping, version, ranking, sampling and complete filters", () =>
  hegel.test(tc => {
    const range = tc.draw(gs.booleans());
    const sampling = tc.draw(gs.sampledFrom(["auto", "off"] as const));
    const cap = tc.draw(gs.sampledFrom([0, 1, 1.5, 49_999, 50_000, 50_001, Infinity, NaN]));
    const kind = tc.draw(gs.sampledFrom([...scalarKinds, "percentiles", "top_values"] as const));
    const aggregation = kind === "percentiles" ? { kind, values: [.5, .99] } : kind === "top_values" ? { kind, limit: 5 } : { kind };
    const version = tc.draw(gs.sampledFrom([{ mode: "all" }, { mode: "current" }, { mode: "number", number: 7 }] as const));
    const ranking = { direction: "bottom" as const, limit: 10, by: tc.draw(gs.sampledFrom(["range", "peak", "latest"] as const)) };
    const values = tc.draw(gs.arrays(gs.text({ maxSize: 16 }), { minSize: 1, maxSize: 5, unique: true }));
    const filters = [{ label: "region", op: "not_in" as const, values }];
    const target: BayouQuery = { refId: "A", namespaceId, definitionId, version, sampling, ranking, groupBy: ["zone"],
      timeMode: range ? "range" : "series", bucketSeconds: range ? "$inactive" : "2m", offsetSeconds: "1h",
      filters: [{ label: "draft", op: "in", values: [] }, ...filters, { label: "", op: "not_in", values: ["unfinished"] }] };
    const charted: BayouFunction = { ...aggregation, groupBy: ["region"], ...(kind === "top_values" ? {} : { ranking: kind === "percentiles" ? { ...ranking, percentile: .99 } : ranking }) };
    const metric = buildApiRequest(target, charted, from, to, true, cap);
    const derived = buildDerivedApiRequest({ ...target, sourceKind: "derived_metric" }, from, to, true, cap);
    expect(metric.source).toEqual({ kind: "metric", definitionId, version, aggregation });
    expect(metric.groupBy).toEqual(["region"]);
    expect(derived.source).toEqual({ kind: "derived_metric", definitionId, version: version.mode === "all" ? { mode: "current" } : version });
    expect(derived.groupBy).toEqual(["zone"]);
    for (const [request, desiredRanking] of [[metric, charted.ranking], [derived, ranking]] as const) {
      expect(request).toMatchObject({ namespaceId, from: from.toISOString(), to: to.toISOString(), offsetSeconds: 3600, filters, excludeInProgress: true, seriesLimit: 1000, pointLimit: 50_000 });
      expect(request.ranking).toEqual(desiredRanking && { ...desiredRanking, by: range ? "range" : desiredRanking.by });
      if (range) {
        expect(request.timeMode).toBe("range");
        expect(request).not.toHaveProperty("bucketSeconds");
      } else expect(request.bucketSeconds).toBe(120);
      if (range || sampling === "off" || (request === metric && kind === "top_values")) expect(request).not.toHaveProperty("downsample");
      else expect(request.downsample).toEqual({ method: "lttb", maxPointsPerSeries: cap >= 1 && cap !== Infinity ? Math.min(50_000, Math.floor(cap)) : 1000 });
      expect(parseQueryRequest(JSON.parse(JSON.stringify(request)))).toMatchObject(request);
    }
    expect(target.ranking).toEqual(ranking);
  }));

test.each(["inline_equation", "analysis"] as const)("isConfiguredTarget leaves partially selected %s inputs to request validation", sourceKind => {
  const blank = { slot: 0, aggregation: { kind: "sum" as const }, groupBy: [], filters: [] };
  const inputs = [blank, { ...blank, slot: 1, definitionId }];
  const target: BayouQuery = { refId: "A", namespaceId, sourceKind, ...(sourceKind === "analysis"
    ? { analysis: { operation: { kind: "correlation" }, inputs } }
    : { equation: { expression: "A + B", inputs } }) };
  expect(isConfiguredTarget(target)).toBe(true);
  expect(isConfiguredTarget({ ...target, namespaceId: undefined })).toBe(false);
});

test("catalog configuration gates and aggregation fan-out honor absent scope and deliberate empty selections", () =>
  hegel.test(tc => {
    const namespace = tc.draw(gs.booleans());
    const definition = tc.draw(gs.booleans());
    const kind = tc.draw(gs.sampledFrom([undefined, "metric", "derived_metric", "inline_equation", "analysis"] as const));
    const selected = tc.draw(gs.subsequences(scalarKinds)).map(kind => ({ kind }));
    const hasPercentiles = tc.draw(gs.booleans());
    const percentiles = { kind: "percentiles" as const, values: hasPercentiles ? [.99] : [] };
    const target: BayouQuery = { refId: "query-ref", sourceKind: kind, namespaceId: namespace ? namespaceId : undefined, definitionId: definition ? definitionId : undefined,
      aggregations: [...selected, percentiles] };
    const catalog = kind !== "analysis" && kind !== "inline_equation";
    expect(isConfiguredTarget(target)).toBe(catalog && namespace && definition);
    expect(targetAggregations(target)).toEqual(kind === undefined || kind === "metric" ? [...selected, ...(hasPercentiles ? [percentiles] : [])] : []);
    if (!namespace || !definition) {
      const error = `query-ref: ${namespace ? "definition" : "namespace"} UUID is required`;
      expect(() => buildApiRequest(target, { kind: "sum" }, from, to)).toThrow(error);
      expect(() => buildDerivedApiRequest(target, from, to)).toThrow(error);
    }
  }));
