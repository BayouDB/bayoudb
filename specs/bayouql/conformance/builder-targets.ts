import type { ScopedVars } from "@grafana/data";
import type {
  BayouAnalysis, BayouDefinitionMetadata, BayouDerivedVersionMetadata, BayouEquationInput,
  BayouLabelDeclaration, BayouMetricDefinitionMetadata, BayouNamespaceSummary, BayouQuery,
} from "../../../apps/grafana-datasource/src/types";

export const namespace: BayouNamespaceSummary = {
  id: "ab000000-0000-4000-8000-000000000001", name: "Starfall Arena", isDefault: true,
};
export const numericId = "ab000000-0000-4000-8000-000000000002";
const stringId = "ab000000-0000-4000-8000-000000000003";
export const derivedId = "ab000000-0000-4000-8000-000000000004";

export function metricDefinition(definitionId: string, name: string, valueType: "numeric" | "string", labels: BayouLabelDeclaration[], versions = [1, 2]): BayouMetricDefinitionMetadata {
  return {
    kind: "metric", namespaceId: namespace.id, definitionId, name, description: null, currentVersion: versions.at(-1)!,
    versions: versions.map(version => ({ definitionId, sourceVersionId: definitionId.replace(/-([a-f\d])/, `-${version}`), version, valueType, granularitySeconds: 5, labels })),
  };
}

export function derivedVersion(definitionId: string, version: number, labels: string[]): BayouDerivedVersionMetadata {
  return {
    sourceVersionId: definitionId.replace(/-([a-f\d])/, `-${version}`), version, status: "current",
    minimumGranularitySeconds: 5, dimensions: labels.map(name => ({ id: name, name })),
    outputUnit: null, formulaSummary: "A / B", dependencyIssues: [],
  };
}

export const historicalDerived = derivedVersion(derivedId, 1, ["old_zone", "region"]);
const currentDerived = derivedVersion(derivedId, 2, ["region", "platform"]);
export const definitions: BayouDefinitionMetadata[] = [
  metricDefinition(numericId, 'queue "wait"', "numeric", ["region", "platform", "mode"].map(name => ({ name, path: name }))),
  metricDefinition(stringId, "players", "string", ["region", "platform"].map(name => ({ name, path: name }))),
  { kind: "derived_metric", definitionId: derivedId, namespaceId: namespace.id, name: "error rate / %", description: null,
    currentVersion: currentDerived.version, status: currentDerived.status, dimensions: currentDerived.dimensions,
    minimumGranularitySeconds: currentDerived.minimumGranularitySeconds, outputUnit: null, formulaSummary: "A / B", dependencyIssues: [] },
];

export const templateValues = {
  namespace: namespace.id, metric: numericId, label: "platform", grouping: ["platform", "mode"],
  region: ["us-east", "eu-west"], platform: ["pc", "console"], split: "region", granularity: "1m",
  delay: "15m", multiplier: -2.5, domain: "player identity", title: ["default", "global"],
};

export type BuilderFixture = {
  name: string;
  target: BayouQuery;
  requests: number;
  scopedVars?: ScopedVars;
  hasGolden?: true;
};

const base = { refId: "Q", namespaceId: namespace.id };
const input = (slot: number, aggregation: BayouEquationInput["aggregation"], fields: Partial<BayouEquationInput> = {}): BayouEquationInput => ({
  slot, definitionId: numericId, version: 2, aggregation, filters: [], groupBy: ["region"], ...fields,
});

const analysis = (name: string, operation: BayouAnalysis["operation"], inputs: BayouEquationInput[], timeMode: BayouQuery["timeMode"] = "series"): BuilderFixture => ({
  name, requests: 1, ...(name === "trend-time-to-threshold" || name === "set-union" ? { hasGolden: true } : {}),
  target: { ...base, sourceKind: "analysis", timeMode, analysis: {
    operation, name: '${title:text} · "analysis"', inputs, bucketSeconds: timeMode === "range" ? "$unused" : "$granularity",
  } },
});

export const builderFixtures: BuilderFixture[] = [
  { name: "numeric-current-auto-with-ordered-fanout", requests: 10, target: {
    ...base, definitionId: numericId, version: { mode: "current" }, sampling: "auto", offsetSeconds: "1d",
    aggregations: [
      { kind: "avg", groupBy: ["region", "platform"], ranking: { direction: "bottom", limit: 3, by: "latest" } },
      { kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"], ranking: { direction: "top", limit: 10, by: "peak", percentile: 0.99 } },
      { kind: "stddev" }, { kind: "count" }, { kind: "min" }, { kind: "first" }, { kind: "sum" }, { kind: "last" }, { kind: "max" }, { kind: "variance" },
    ],
    filters: [{ label: "region", op: "in", values: ['eu,"west"', "ap\\south", "_%,é"] }, { label: "platform", op: "not_in", values: ["console"] }],
  } },
  { name: "numeric-all-history-in-range", hasGolden: true, requests: 1, target: {
    ...base, sourceKind: "metric", definitionId: numericId, version: { mode: "all" }, timeMode: "range", bucketSeconds: "$unused",
    // A prior series ranking stays in the Builder draft when switched to range.
    aggregations: [{ kind: "sum", groupBy: ["platform"], ranking: { direction: "top", limit: 1, by: "latest" } }],
    equation: { expression: "$inactive", inputs: [] },
    analysis: { operation: { kind: "correlation" }, inputs: [], bucketSeconds: "$unused" },
  } },
  { name: "strings-numbered-with-top-values", hasGolden: true, requests: 3, target: {
    ...base, sourceKind: "metric", definitionId: stringId, version: { mode: "number", number: 1 }, bucketSeconds: 300,
    aggregations: [{ kind: "top_values", limit: 4, groupBy: ["platform"] }, { kind: "count" }, { kind: "approx_distinct", groupBy: ["region"] }],
  } },
  { name: "templates-with-dynamic-selectors-and-repeated-panel", hasGolden: true, requests: 1, scopedVars: { region: { value: ['} select max() "', "100%_\\,雪"] } }, target: {
    ...base, namespaceId: "$namespace", definitionId: "${metric}", bucketSeconds: "[[granularity]]", offsetSeconds: "$delay", sampling: "off",
    filters: [{ label: "$label", op: "in", values: ["[[platform]]"] },
      { label: "region", op: "not_in", values: ["prefix-${region}-suffix", "${region:json}", ""] }],
    aggregations: [{ kind: "count", groupBy: ["$grouping", "${split:text}"] }],
  } },
  { name: "derived-historical-dimensions", hasGolden: true, requests: 1, target: {
    ...base, sourceKind: "derived_metric", definitionId: derivedId, version: { mode: "number", number: 1 }, bucketSeconds: "5m",
    offsetSeconds: "1w", sampling: "off", groupBy: ["old_zone"], filters: [{ label: "old_zone", op: "not_in", values: ["test"] }],
    ranking: { direction: "bottom", limit: 7, by: "peak" },
  } },
  { name: "formula-nonconsecutive-ordered-slots-and-templates", hasGolden: true, requests: 1,
    scopedVars: { title: { value: ["scoped", "legend"] }, multiplier: { value: "1e-3" } }, target: {
    ...base, sourceKind: "inline_equation", offsetSeconds: 86400, ranking: { direction: "top", limit: 4, by: "latest" },
    equation: { expression: "-(D - A) / (C + $multiplier)", name: '${title:text} · "formula"', bucketSeconds: "${granularity}", inputs: [
      input(3, { kind: "percentiles", values: [0.95] }, { groupBy: ["region", "platform"], offsetSeconds: "$delay" }),
      input(0, { kind: "count" }, { definitionId: "$metric", offsetSeconds: "1h", groupBy: [], filters: [{ label: "region", op: "in", values: ["$region"] }] }),
      input(2, { kind: "avg" }, { version: 1 }),
    ] },
  } },
  analysis("trend-line", { kind: "trend", output: "line" }, [input(0, { kind: "avg" })]),
  analysis("trend-slope", { kind: "trend", output: "slope" }, [input(0, { kind: "avg" })]),
  analysis("trend-time-to-threshold", { kind: "trend", output: "time_to_threshold", threshold: -0.25 }, [input(0, { kind: "max" }, { offsetSeconds: "5m" })]),
  analysis("correlation", { kind: "correlation" }, [input(0, { kind: "avg" }), input(1, { kind: "percentiles", values: [0.95] })]),
  ...(["compliance", "burn_rate", "budget_remaining"] as const).map((output, index) => analysis(`slo-${output}`, { kind: "slo", output, objective: 0.975 },
    [input(0, { kind: "sum" }), input(1, { kind: "count" })], index === 1 ? "series" : "range")),
  ...(["union", "intersection", "difference", "jaccard", "intersection_ratio"] as const).map((output, index) => analysis(`set-${output}`, { kind: "set", output, identityDomain: index === 0 ? "$domain" : undefined },
    [input(0, { kind: "approx_distinct" }, { definitionId: stringId }), input(1, { kind: "approx_distinct" }, { definitionId: stringId, version: 1 })], index < 2 ? "series" : "range")),
];
