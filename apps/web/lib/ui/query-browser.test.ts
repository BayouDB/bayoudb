import { describe, expect, test } from "bun:test";

import {
  buildBrowserQuery,
  builderError,
  builderShape,
  defaultNamespaceId,
  deriveHistoryQueryShape,
  formatMeasurementValue,
  initialBrowserQuery,
  measurementLabel,
  parseQueryBrowserUrl,
  queryBrowserUrl,
  queryChartData,
  queryTableRows,
  seedSource,
  selectNamespace,
  sortBrowserSources,
  sourceOptionLabel,
  type BrowserDerivedSource,
  type BrowserMetricSource,
  type BrowserNamespace,
  type VersionQueryMetadata,
} from "./query-browser";

const METRIC_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
const VERSION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987b";
const DERIVED_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987d";
const DERIVED_VERSION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987e";
const DEFAULT_NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09700";
const TEAM_NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09701";

test("measurement values hide binary floating-point noise without rounding useful precision away", () => {
  expect(formatMeasurementValue(1359.3999999999999)).toBe("1,359.4");
  expect(formatMeasurementValue(0.0001234567890123)).toBe("0.000123456789012");
});
const namespaces: BrowserNamespace[] = [
  { id: TEAM_NAMESPACE_ID, name: "Team A", isDefault: false },
  { id: DEFAULT_NAMESPACE_ID, name: "default", isDefault: true },
];


const labels = [{ name: "region", path: "payload.region" }, { name: "platform", path: "payload.platform" }];
const version: VersionQueryMetadata = {
  sourceVersionId: VERSION_ID,
  version: 2,
  valueType: "numeric",
  granularitySeconds: 30,
  labels,
};
const metricSource: BrowserMetricSource = {
  kind: "metric",
  definitionId: METRIC_ID,
  name: "latency",
  description: null,
  currentVersion: 2,
  versions: [version],
};
const derivedSource: BrowserDerivedSource = {
  kind: "derived_metric",
  definitionId: DERIVED_ID,
  name: "error_share",
  description: null,
  currentVersion: 3,
  status: "needs_review",
  minimumGranularitySeconds: 90,
  dimensions: [{ id: "dim-1", name: "region" }],
  outputUnit: "percent",
  formulaSummary: "100 × errors ÷ (errors + successes)",
  dependencyIssues: [{ slot: 1, alias: "successes", issue: "superseded" }],
};

describe("data browser model", () => {
  test("builds a bounded metric request from current-version controls", () => {
    const state = initialBrowserQuery(namespaces, [metricSource], new Date("2027-01-15T09:00:00Z"));
    const request = buildBrowserQuery({ ...state, fromLocal: "2027-01-15T08:00", toLocal: "2027-01-15T09:00" });
    expect(request).toMatchObject({
      namespaceId: DEFAULT_NAMESPACE_ID,
      source: { kind: "metric", definitionId: METRIC_ID, version: { mode: "current" }, aggregation: { kind: "sum" } },
      bucketSeconds: 30,
      groupBy: ["region", "platform"],
      seriesLimit: 100,
      pointLimit: 50_000,
    });
  });

  test("loads namespaces before catalog sources and picks the marked default", () => {
    expect(defaultNamespaceId(namespaces)).toBe(DEFAULT_NAMESPACE_ID);
    const blank = initialBrowserQuery(namespaces, [], new Date("2027-01-15T09:00:00Z"));
    expect(blank).toMatchObject({ namespaceId: DEFAULT_NAMESPACE_ID, definitionId: "" });
    // Catalog order is normalized at the scope boundary, not left to each
    // source picker implementation.
    expect(seedSource(blank, [metricSource])).toMatchObject({
      namespaceId: DEFAULT_NAMESPACE_ID,
      sourceKind: "metric",
      definitionId: METRIC_ID,
    });
  });

  test("changing namespace drops every source-specific control before loading its catalog", () => {
    const current = initialBrowserQuery(namespaces, [metricSource], new Date("2027-01-15T09:00:00Z"));
    const changed = selectNamespace({
      ...current,
      versionMode: "number",
      versionNumber: "2",
      aggregation: "percentiles",
      groupBy: ["region"],
      filters: [{ label: "region", op: "in", values: "us" }],
    }, TEAM_NAMESPACE_ID);
    expect(changed).toMatchObject({
      namespaceId: TEAM_NAMESPACE_ID,
      sourceKind: "metric",
      definitionId: "",
      versionMode: "current",
      versionNumber: "1",
      aggregation: "sum",
      groupBy: [],
      filters: [],
    });
    expect(selectNamespace(changed, TEAM_NAMESPACE_ID)).toBe(changed);
  });

  test("sorts structural catalog rows without requiring a query-browser source shape", () => {
    const ordered = sortBrowserSources([
      { definitionId: "z", kind: "metric" as const, name: "alpha", localOnly: true },
      { definitionId: "b", kind: "metric" as const, name: "alpha", localOnly: false },
      { definitionId: "a", kind: "derived_metric" as const, name: "alpha", localOnly: true },
    ]);

    expect(ordered.map(({ definitionId, kind, name }) => ({ definitionId, kind, name }))).toEqual([
      { definitionId: "a", kind: "derived_metric", name: "alpha" },
      { definitionId: "b", kind: "metric", name: "alpha" },
      { definitionId: "z", kind: "metric", name: "alpha" },
    ]);
  });

  test("sorts same-name cross-kind sources deterministically and labels kind first", () => {
    const sameNameDerived: BrowserDerivedSource = { ...derivedSource, name: "latency" };
    const ordered = sortBrowserSources([metricSource, sameNameDerived]);
    expect(ordered.map((source) => [source.kind, source.name, source.definitionId])).toEqual([
      ["derived_metric", "latency", DERIVED_ID],
      ["metric", "latency", METRIC_ID],
    ]);
    expect(ordered.map(sourceOptionLabel)).toEqual(["equation · latency", "metric · latency"]);
    // A history selection is only meaningful against versions from the active
    // namespace's catalog; a namespace reset removes it before submission.
    expect(seedSource(selectNamespace(initialBrowserQuery(namespaces, [metricSource]), TEAM_NAMESPACE_ID), [sameNameDerived]))
      .toMatchObject({ namespaceId: TEAM_NAMESPACE_ID, sourceKind: "derived_metric", definitionId: DERIVED_ID });
  });

  test("offers all-version history only for the active base source", () => {
    const history = {
      ...metricSource,
      versions: [
        version,
        { ...version, sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 1 },
      ],
    };
    const state = { ...initialBrowserQuery(namespaces, [history]), versionMode: "all" as const };
    expect(builderShape(state, [history])).toMatchObject({ kind: "metric", valueType: "numeric" });
    expect(buildBrowserQuery(state).source).toMatchObject({ kind: "metric", version: { mode: "all" } });
    const derivedState = { ...initialBrowserQuery(namespaces, [derivedSource]), versionMode: "all" as const };
    expect(buildBrowserQuery(derivedState).source).toMatchObject({ kind: "derived_metric", version: { mode: "current" } });
  });

  test("a derived selection defaults to its minimum bucket and every dimension", () => {
    const state = initialBrowserQuery(namespaces, [derivedSource], new Date("2027-01-15T09:00:00Z"));
    expect(state).toMatchObject({
      namespaceId: DEFAULT_NAMESPACE_ID,
      sourceKind: "derived_metric",
      definitionId: DERIVED_ID,
      bucketSeconds: "90",
      groupBy: ["region"],
    });
    const request = buildBrowserQuery(state);
    // No caller aggregation reaches the wire for a derived source.
    expect(request).toMatchObject({
      namespaceId: DEFAULT_NAMESPACE_ID,
      source: { kind: "derived_metric", definitionId: DERIVED_ID, version: { mode: "current" } },
    });
    expect("aggregation" in request.source).toBe(false);
  });

  test("a derived selection never emits all-version history even if the state carries it", () => {
    const state = { ...initialBrowserQuery(namespaces, [derivedSource]), versionMode: "all" as const };
    expect(buildBrowserQuery(state).source).toMatchObject({ version: { mode: "current" } });
  });

  test("the builder shape hides the value type for a derived source and surfaces its status", () => {
    const derivedState = initialBrowserQuery(namespaces, [derivedSource]);
    expect(builderShape(derivedState, [derivedSource])).toEqual({
      kind: "derived_metric",
      granularitySeconds: 90,
      labels: [{ name: "region" }],
      status: "needs_review",
      outputUnit: "percent",
      formulaSummary: "100 × errors ÷ (errors + successes)",
      dependencyIssues: derivedSource.dependencyIssues,
    });
    expect(builderError(derivedState, [derivedSource])).toBeNull();

    const metricState = initialBrowserQuery(namespaces, [metricSource]);
    expect(builderShape(metricState, [metricSource])).toMatchObject({ kind: "metric", valueType: "numeric", granularitySeconds: 30 });
  });

  test("normalizes percentile controls and reads one scalar series per level", () => {
    const state = initialBrowserQuery(namespaces, [metricSource]);
    const source = buildBrowserQuery({ ...state, aggregation: "percentiles", percentiles: "0.99, bad, 0.5" }).source;
    expect(source.kind === "metric" && source.aggregation).toEqual({ kind: "percentiles", values: [0.99, 0.5] });

    const rows = queryTableRows({
      apiVersion: "v1", source: { namespaceId: DEFAULT_NAMESPACE_ID, kind: "metric", definitionId: METRIC_ID }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [
        { sourceVersionId: VERSION_ID, version: 2, measurement: { kind: "percentile", level: 0.5 }, labels: { region: "us" }, points: [{ bucket: "2027-01-15T08:00:00Z", value: 42 }] },
        { sourceVersionId: VERSION_ID, version: 2, measurement: { kind: "percentile", level: 0.99 }, labels: { region: "us" }, points: [{ bucket: "2027-01-15T08:00:00Z", value: 99 }] },
      ],
    });
    expect(rows.map(({ measurement, value }) => [measurement, value])).toEqual([["p50", 42], ["p99", 99]]);
    expect(queryChartData(rows).series).toHaveLength(2);
  });

  test("names each measurement the way an operator reads it", () => {
    expect(measurementLabel({ kind: "derived" })).toBe("equation");
    expect(measurementLabel({ kind: "aggregate", aggregation: "approx_distinct" })).toBe("approx distinct");
    expect(measurementLabel({ kind: "percentile", level: 0.999 })).toBe("p99.9");
  });

  test("charts each series and measurement independently without connecting unrelated points", () => {
    const percentile = (level: number, region: string, points: Array<{ bucket: string; value: number }>) => ({
      sourceVersionId: VERSION_ID,
      version: 2,
      measurement: { kind: "percentile" as const, level },
      labels: { region },
      points,
    });
    const rows = queryTableRows({
      apiVersion: "v1", source: { namespaceId: DEFAULT_NAMESPACE_ID, kind: "metric", definitionId: METRIC_ID }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [
        percentile(0.5, "eu", [{ bucket: "2027-01-15T08:00:00Z", value: 10 }, { bucket: "2027-01-15T08:05:00Z", value: 11 }]),
        percentile(0.99, "eu", [{ bucket: "2027-01-15T08:00:00Z", value: 20 }, { bucket: "2027-01-15T08:05:00Z", value: 21 }]),
        percentile(0.5, "us", [{ bucket: "2027-01-15T08:00:00Z", value: 30 }]),
        percentile(0.99, "us", [{ bucket: "2027-01-15T08:00:00Z", value: 40 }]),
      ],
    });
    const chart = queryChartData(rows);
    expect(chart.series).toHaveLength(4);
    expect(chart.points.map(({ bucket }) => bucket)).toEqual(["2027-01-15T08:00:00Z", "2027-01-15T08:05:00Z"]);
    // A bucket a series never reported omits the key entirely, so the line breaks instead of dropping to zero.
    expect(chart.series.map((key) => chart.points.filter((point) => point[key] !== undefined).length)).toEqual([2, 2, 1, 1]);
  });

  test("a derived response charts one series per label set", () => {
    const rows = queryTableRows({
      apiVersion: "v1", source: { namespaceId: DEFAULT_NAMESPACE_ID, kind: "derived_metric", definitionId: DERIVED_ID }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
      series: [{ sourceVersionId: DERIVED_VERSION_ID, version: 3, measurement: { kind: "derived" }, labels: { region: "us" }, points: [{ bucket: "2027-01-15T08:00:00Z", value: 12.5 }] }],
    });
    expect(rows).toEqual([{
      key: "0:0",
      chartSeriesKey: `${DERIVED_VERSION_ID}:{"region":"us"}:derived`,
      version: 3,
      labels: "region=us",
      labelsMap: { region: "us" },
      bucket: "2027-01-15T08:00:00Z",
      measurement: "equation",
      value: 12.5,
    }]);
  });

  test("splits authored filter text into value sets and drops empty rows", () => {
    const state = initialBrowserQuery(namespaces, [metricSource]);
    const request = buildBrowserQuery({
      ...state,
      groupBy: [],
      filters: [
        { label: "platform", op: "not_like", values: "p%, bot%" },
        { label: "region", op: "in", values: " us , eu ,us, " },
        { label: "region", op: "not_in", values: "   " },
      ],
    });
    expect(request.groupBy).toEqual([]);
    expect(request.filters).toEqual([
      { label: "platform", op: "not_like", values: ["p%", "bot%"] },
      { label: "region", op: "in", values: ["us", "eu"] },
    ]);
  });

  test("derives a shared history shape and least common output bucket", () => {
    const shape = deriveHistoryQueryShape([
      version,
      { ...version, sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 1, granularitySeconds: 45, labels: [...labels].reverse() },
    ]);
    expect(shape).toEqual({
      compatible: true,
      valueType: "numeric",
      granularitySeconds: 90,
      labels: [...labels].sort((left, right) => left.name.localeCompare(right.name)),
    });
  });

  test("explains incompatible value types and labels before history submission", () => {
    expect(deriveHistoryQueryShape([version, { ...version, valueType: "string", version: 1 }])).toEqual({
      compatible: false,
      reason: "History contains both numeric and string versions.",
    });
    expect(deriveHistoryQueryShape([version, { ...version, version: 1, labels: [{ name: "region", path: "payload.region" }] }])).toEqual({
      compatible: false,
      reason: "History contains incompatible label declarations.",
    });
    const incompatible: BrowserMetricSource = {
      ...metricSource,
      versions: [version, { ...version, version: 1, valueType: "string" }],
    };
    expect(builderError({ ...initialBrowserQuery(namespaces, [incompatible]), versionMode: "all" }, [incompatible]))
      .toBe("History contains both numeric and string versions.");
  });
  test("canonicalizes namespace and selection URL state in two stages", () => {
    const selected = new URLSearchParams({
      namespace: DEFAULT_NAMESPACE_ID,
      kind: "metric",
      selected: METRIC_ID,
    });
    expect(parseQueryBrowserUrl(selected, namespaces)).toEqual({
      namespaceId: DEFAULT_NAMESPACE_ID,
      selection: { kind: "metric", definitionId: METRIC_ID },
    });
    expect(queryBrowserUrl(parseQueryBrowserUrl(selected, namespaces, [metricSource]))).toBe(
      `/query?namespace=${DEFAULT_NAMESPACE_ID}&kind=metric&selected=${METRIC_ID}`,
    );

    const duplicate = new URLSearchParams(
      `namespace=${TEAM_NAMESPACE_ID}&namespace=${DEFAULT_NAMESPACE_ID}&kind=metric&selected=${METRIC_ID}`,
    );
    expect(parseQueryBrowserUrl(duplicate, namespaces, [metricSource])).toEqual({
      namespaceId: DEFAULT_NAMESPACE_ID,
      selection: { kind: "metric", definitionId: METRIC_ID },
    });

    const wrongKind = new URLSearchParams({
      namespace: DEFAULT_NAMESPACE_ID,
      kind: "derived_metric",
      selected: METRIC_ID,
    });
    expect(parseQueryBrowserUrl(wrongKind, namespaces, [metricSource])).toEqual({
      namespaceId: DEFAULT_NAMESPACE_ID,
      selection: null,
    });
  });

});
