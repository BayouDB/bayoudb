import { expect, test } from "bun:test";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { compileBayouQL, formatBayouQL, MAX_BAYOUQL_LENGTH, normalizeBayouQLTarget, parseBayouQL, type BayouQLBindingContext, type BayouQLResult } from "../src/dsl";
import { BayouTemplating } from "../src/templating";
import type { BayouDerivedDefinitionMetadata, BayouDerivedVersionMetadata, BayouMetricDefinitionMetadata, BayouQuery } from "../src/types";
import { templateService } from "./template-service";

const id = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const namespace = { id: id(1), name: "production", isDefault: true };
const otherNamespace = { id: id(2), name: "staging", isDefault: false };
const metric = (name: string, key: number, valueType: "numeric" | "string" = "numeric"): BayouMetricDefinitionMetadata => ({
  kind: "metric", namespaceId: namespace.id, definitionId: id(key), name, description: null, currentVersion: 4,
  versions: [3, 4].map(version => ({ definitionId: id(key), sourceVersionId: id(key * 10 + version), version, valueType,
    granularitySeconds: version === 3 ? 30 : 60, labels: ["region", "service", "platform", 'tier"\\'].map(name => ({ name, path: name })) })),
});
const latency = metric("request latency 🐊", 10);
const errors = metric("errors", 11);
const players = metric("players", 12, "string");
const derived: BayouDerivedDefinitionMetadata = { kind: "derived_metric", namespaceId: namespace.id, definitionId: id(13), name: "Error rate", description: null,
  currentVersion: 2, status: "current", minimumGranularitySeconds: 60, dimensions: [{ id: "region", name: "region" }], outputUnit: null, formulaSummary: "A / B", dependencyIssues: [] };
const historical: BayouDerivedVersionMetadata = { sourceVersionId: id(99), version: 1, status: "current", minimumGranularitySeconds: 120,
  dimensions: [{ id: "site", name: "site" }], outputUnit: null, formulaSummary: "A / B", dependencyIssues: [] };
const catalog = { namespaces: [namespace, otherNamespace], definitions: [latency, errors, players, derived] };
const templating = new BayouTemplating(templateService({ namespace: namespace.id, errorMetric: errors.definitionId, region: ["us,east", 'quote"\\', "50%_done"],
  platform: ["pc", "console"], label: ["region", "platform"], interval: "5m", scale: 100, threat: '1) range sampling off', many: Array.from({ length: 51 }, (_, i) => String(i)) }));
const context: BayouQLBindingContext = { namespaces: catalog.namespaces, getDefinitions: async () => catalog.definitions, getDerivedVersions: async () => [historical], templating };
const header = 'namespace "production"\n';
const inputA = 'let A = metric errors @3 select count() by (region)';
const inputB = 'let B = metric errors @4 select count() by (region)';
const setInputs = 'let A = metric players @3 select approx_distinct() by (region)\nlet B = metric players @4 select approx_distinct() by (region)';
const value = <T>(result: BayouQLResult<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.value;
};
const diagnostic = <T>(result: BayouQLResult<T>) => {
  if (result.ok) throw new Error("Expected a BayouQL diagnostic");
  return result.diagnostics[0]!;
};

const roundTrips = [
  'metric "request latency 🐊" @current {region in ($region, "edge-${platform}"), "tier\\\"\\\\" not in ("test", "")}\nselect avg(), percentiles(.99, .5) by (service) top 10 by peak at .99\nevery 5m offset 1d sampling off',
  'metric players @all select top_values(20) by (region), count() bottom 2 by range range',
  'derived "Error rate" @current {region in ($region)} by (region) top 10 by latest every $interval',
  'derived "Error rate" @1 {site in ("test")} by (site) every 2m',
  'let D = metric errors @current select count() by ($label) offset 1d\nlet A = metric errors @3 select sum() by (region)\nformula D / A * $scale top 5 by peak\nevery $interval offset 1h legend "Error % / ${platform:text}" sampling off',
  // Starfall Arena query shapes: dashboard-scoped namespace, rollup and predicates,
  // formula percent labels, and whole-range set comparison over pinned metrics.
  `namespace $namespace\nmetric id("${latency.definitionId}") @current {region in ($region), platform in ($platform)} select avg() by ($label) every $interval`,
  `${setInputs}\nanalysis set(A,B) intersection_ratio range legend "Returning players"`,
  `${inputA}\n${inputB}\nanalysis correlation(A,B) every $interval legend "Correlation"`,
  ...["slope", "line", "time_to_threshold threshold -4.2e1"].map(option => `${inputA}\nanalysis trend(A) ${option} every auto`),
  ...["compliance", "burn_rate", "budget_remaining"].map(option => `${inputA}\n${inputB}\nanalysis slo(A,B) ${option} objective .999 range`),
  ...["union", "intersection", "difference", "jaccard"].map(option => `${setInputs}\nanalysis set(A,B) ${option} identity "Player IDs" every 5m`),
];
for (const source of roundTrips) {
  test(`BayouQL round trip: ${source.split("\n").at(-1)!.slice(0, 90)}`, async () => {
    const original = value(await compileBayouQL(source.startsWith("namespace") ? source : header + source, context));
    const formatted = value(formatBayouQL(original, { catalog }));
    const reparsed = value(await compileBayouQL(formatted, context));
    expect(normalizeBayouQLTarget(reparsed)).toEqual(normalizeBayouQLTarget(original));
    expect(value(formatBayouQL(reparsed, { catalog }))).toBe(formatted);
  });
}

test("all generated Starfall Arena targets round-trip through the compiler", async () => {
  const demoDashboardScript = "../../../scripts/demo-dashboards.mjs";
  const { buildDemoDashboards }: { buildDemoDashboards(namespaceId: string, catalog: {
    metrics: Record<string, { id: string; version: number }>; equations: Record<string, { id: string }>;
  }): { panels: { title: string; targets?: BayouQuery[] }[] }[] } = await import(demoDashboardScript);
  const numeric = ["session_minutes", "match_minutes", "hero_damage", "hero_wins", "net_revenue_usd", "queue_seconds", "server_tick_ms", "server_cpu_pct", "concurrent_players", "server_capacity", "crash_free_sessions"];
  const string = ["active_players", "match_players", "paying_players", "purchased_offers"];
  const metrics = [...numeric, ...string].map((name, i) => {
    const definition = metric(name, 100 + i, string.includes(name) ? "string" : "numeric");
    return { ...definition, versions: definition.versions.map(version => ({ ...version, labels: [...version.labels, ...["cohort", "hero"].map(name => ({ name, path: name }))] })) };
  });
  const equations = ["crash_rate_pct", "revenue_per_payer_usd", "server_error_rate_pct"].map((name, i) => ({ ...derived, name, definitionId: id(200 + i), dimensions: [...derived.dimensions, { id: "platform", name: "platform" }] }));
  const dashboards = buildDemoDashboards(namespace.id, {
    metrics: Object.fromEntries(metrics.map(item => [item.name, { id: item.definitionId, version: item.currentVersion }])),
    equations: Object.fromEntries(equations.map(item => [item.name, { id: item.definitionId }])),
  });
  const snapshot = { ...catalog, definitions: [...metrics, ...equations] };
  const demo = { ...context, getDefinitions: () => snapshot.definitions, templating: new BayouTemplating(templateService({ namespace: namespace.id, region: ["eu-west", "us-east"], platform: "mobile", granularity: "5m", split: "region" })) };
  const modes = new Set<BayouQuery["sourceKind"]>();
  for (const dashboard of dashboards) for (const panel of dashboard.panels) for (const target of panel.targets ?? []) {
    const formatted = value(formatBayouQL(target, { catalog: snapshot }));
    const compiled = value(await compileBayouQL(formatted, demo));
    expect(normalizeBayouQLTarget(compiled)).toEqual(normalizeBayouQLTarget(target));
    expect(value(formatBayouQL(compiled, { catalog: snapshot }))).toBe(formatted);
    modes.add(compiled.sourceKind);
  }
  expect(modes).toEqual(new Set(["metric", "derived_metric", "inline_equation", "analysis"]));
});

test("canonical text sheds inactive drafts without inventing a query", () => {
  expect(diagnostic(formatBayouQL({ refId: "A" })).message).toContain("namespace");
  expect(diagnostic(formatBayouQL({ refId: "A", namespaceId: namespace.id, definitionId: errors.definitionId, aggregations: [] })).message).toContain("metric function");
  const original = { refId: "Z", hide: true, namespaceId: namespace.id, definitionId: errors.definitionId, timeMode: "range", bucketSeconds: "$inactive",
    sampling: "off", ranking: { direction: "bottom", by: "peak", limit: 3 }, aggregations: [{ kind: "sum" }], filters: [{ label: "region", op: "in", values: [] }],
    equation: { expression: "", inputs: [] }, analysis: { operation: { kind: "correlation" }, inputs: [] } } as const;
  const query = { ...original, aggregations: [...original.aggregations], filters: [{ ...original.filters[0], values: [] }], equation: { expression: "", inputs: [] }, analysis: { operation: { kind: "correlation" as const }, inputs: [] } };
  expect(value(formatBayouQL(query, { catalog }))).toBe(`${header}metric "errors" @current\nselect sum()\nrange`);
  expect(normalizeBayouQLTarget(query)).not.toHaveProperty("hide");
});

test("parse errors locate the offending token in UTF-16 and malformed code never discovers metadata", async () => {
  const source = header + 'metric "🧪" {region in ()} select count()';
  const error = diagnostic(parseBayouQL(source));
  expect(error.span).toEqual({ start: source.indexOf(")"), end: source.indexOf(")") + 1 });
  for (const invalid of [source, header + 'metric errors {region not like ("*")} select count()', header + 'metric "bad\\q" select count()',
    header + 'metric errors select sum() range every 5m', header + 'metric errors select', header + inputA + '\nformula (A + )']) {
    let loads = 0;
    expect((await compileBayouQL(invalid, { ...context, getDefinitions: () => { loads++; return []; } })).ok).toBe(false);
    expect(loads).toBe(0);
  }
  expect(diagnostic(parseBayouQL(" ".repeat(MAX_BAYOUQL_LENGTH + 1))).message).toContain("characters");
  expect(diagnostic(parseBayouQL("A ".repeat(4097))).message).toContain("tokens");
});

test("Code bounds metric fan-out and refuses non-range ranking for each whole-range mode", async () => {
  const query = (count: number) => `${header}metric errors select ${Array.from({ length: count }, () => "count()").join(", ")}`;
  expect(value(await compileBayouQL(query(11), context)).aggregations).toHaveLength(11);
  expect(diagnostic(parseBayouQL(query(12))).message).toContain("at most 11");
  for (const source of ["metric errors select count() by (region)", 'derived "Error rate" by (region)', `${inputA}\nformula A`]) {
    for (const reducer of ["peak", "latest"]) {
      const code = `${header}${source} top 10 by ${reducer} range`;
      const failure = diagnostic(parseBayouQL(code));
      expect(failure.message).toContain("must rank by range");
      expect(code.slice(failure.span.start, failure.span.end)).toBe(`top 10 by ${reducer}`);
    }
  }
  const builder = value(await compileBayouQL(`${header}metric errors select count() by (region) top 10 by latest every auto`, context));
  expect(value(formatBayouQL({ ...builder, timeMode: "range" }, { catalog }))).toContain("top 10 by range\nrange");
});

test("binding is exact, kind- and namespace-scoped, and stale names cannot change identity", async () => {
  const query = header + 'metric errors select count()';
  const similarlyNamed = { ...derived, name: "errors" };
  const foreign = { ...errors, namespaceId: otherNamespace.id, definitionId: id(52) };
  expect(value(await compileBayouQL(query, { ...context, getDefinitions: () => [errors, similarlyNamed, foreign] })).definitionId).toBe(errors.definitionId);
  expect(diagnostic(await compileBayouQL(query.replace("errors", "Errors"), context)).message).toContain("Unavailable");
  const duplicate = { ...errors, definitionId: id(53) };
  expect(diagnostic(await compileBayouQL(query, { ...context, getDefinitions: () => [errors, duplicate] })).message).toContain("Ambiguous");
  expect(diagnostic(await compileBayouQL(query, { ...context, priorCatalog: catalog, getDefinitions: () => [duplicate] })).message).toContain("different source");
  expect(diagnostic(await compileBayouQL(query, { ...context, getDefinitions: async () => { throw new Error("discovery error"); } })).message).toContain("Could not load");
  const target = value(await compileBayouQL(query, context));
  expect(value(formatBayouQL(target, { catalog: { ...catalog, definitions: [duplicate] } }))).toContain(`id("${errors.definitionId}")`);
  expect(value(formatBayouQL(target, { catalog: { ...catalog, definitions: [errors, duplicate] } }))).toContain(`id("${errors.definitionId}")`);
  expect(value(formatBayouQL(target, { catalog, identity: "id" }))).toContain(`namespace id("${namespace.id}")`);
});

test("numbered derived versions load their own dimensions, never borrowing current dimensions", async () => {
  const source = header + 'derived "Error rate" @1 by (site) every 2m';
  let calls = 0;
  const contextWithHistory = { ...context, getDerivedVersions: async (ns: string, def: string) => {
    calls++;
    expect([ns, def]).toEqual([namespace.id, derived.definitionId]);
    return [historical];
  } };
  expect((await compileBayouQL(source, contextWithHistory)).ok).toBe(true);
  expect(diagnostic(await compileBayouQL(source.replace("(site)", "(region)"), contextWithHistory)).message).toContain("not a grouping label");
  expect((await compileBayouQL(source.replace("@1 by (site)", "@current by (region)"), contextWithHistory)).ok).toBe(true);
  expect(calls).toBe(2);
  expect(diagnostic(await compileBayouQL(source, { ...context, getDerivedVersions: undefined })).message).toContain("version-specific");
});

test("dashboard variables stay typed and never become grammar or persisted selections", async () => {
  const source = 'namespace $namespace metric $errorMetric {region in ($region, ${platform:csv}, "prefix-${platform}", $threat)} select count() by ($label) every [[interval]]';
  const target = value(await compileBayouQL(source, context));
  expect([target.namespaceId, target.definitionId, target.bucketSeconds]).toEqual(["$namespace", "$errorMetric", "[[interval]]"]);
  expect(target.filters?.[0]?.values).toEqual(["$region", "${platform:csv}", "prefix-${platform}", "$threat"]);
  const resolved = templating.query(target);
  expect(resolved.filters?.[0]?.values).toEqual(["us,east", 'quote"\\', "50%_done", "pc,console", "prefix-pc", "prefix-console", "1) range sampling off"]);
  expect(resolved.aggregations?.[0]?.groupBy).toEqual(["region", "platform"]);
  expect(resolved.timeMode).toBe("series");
  expect(diagnostic(await compileBayouQL(source.replace("$errorMetric", "errors"), context)).message).toContain("variable namespace");
  expect(diagnostic(await compileBayouQL(source.replace("$threat", "$many"), context)).message).toContain("more than 50");
  expect(diagnostic(await compileBayouQL(source, { ...context, templating: undefined })).message).toContain("Scoped dashboard variables");
  expect(diagnostic(await compileBayouQL(source.replace("$errorMetric", "$region"), context)).message).toContain("more than 1");
  expect(diagnostic(await compileBayouQL(`${header}${inputA}\nformula A * $threat`, context)).message).toContain("finite number");
});

test("a selector changing during an async metadata load cannot validate against stale scope", async () => {
  const variables = { namespace: namespace.id };
  const ticket = 'namespace $namespace metric id("' + errors.definitionId + '") select count()';
  const failure = diagnostic(await compileBayouQL(ticket, {
    ...context, templating: new BayouTemplating(templateService(variables)),
    async getDefinitions() {
      await Promise.resolve();
      variables.namespace = otherNamespace.id;
      return [errors];
    },
  }));
  expect(failure.message).toContain("changed during discovery");
  expect(ticket.slice(failure.span.start, failure.span.end)).toBe("$namespace");
});

test("unusable metadata fails without attempting an unbounded common bucket calculation", async () => {
  const malformed = { ...errors, versions: errors.versions.map(version => ({ ...version, granularitySeconds: NaN })) };
  expect(diagnostic(await compileBayouQL(`${header}${inputA}\nformula A`, { ...context, getDefinitions: () => [malformed] })).message).toContain("usable stored granularity");
});

test("binder refuses unsupported aggregates, incompatible history and invalid ranks/analysis", async () => {
  for (const [source, expected] of [
    ['metric errors @all select count()', "explicit interval"],
    ['metric errors select approx_distinct()', "incompatible"],
    ['metric errors select count() every 30s', "multiple"],
    ['metric errors select count() offset 1s', "offset"],
    ['metric players select top_values(10) by (region) top 5 by range', "top_values"],
    ['metric errors select percentiles(.5, .9) by (region) top 999 by range at .9', "measurement"],
    ['metric errors select percentiles(.5) by (region) top 5 by range at .9', "percentile"],
    [`${inputA}\nanalysis trend(A) slope range`, "bucketed"],
    [`${inputA}\n${inputB.replace("(region)", "(service)")}\nanalysis correlation(A,B)`, "same grouping"],
    [`${setInputs}\nanalysis correlation(A,B)`, "incompatible"],
    [`${inputA}\n${inputB}\nformula A`, "unused input"],
  ] as const) expect(diagnostic(await compileBayouQL(header + source, context)).message.toLowerCase()).toContain(expected);
});


test("BayouQL binds compatible history at the API version limit and rejects one too many", async () => {
  const versions = Array.from({ length: MAX_QUERY_VERSIONS + 1 }, (_, i) => ({ ...errors.versions[0]!, version: i + 1 }));
  const source = `${header}metric errors @all select count() range`;
  expect((await compileBayouQL(source, { ...context, getDefinitions: () => [{ ...errors, versions: versions.slice(1) }] })).ok).toBe(true);
  const { message, span } = diagnostic(await compileBayouQL(source, { ...context, getDefinitions: () => [{ ...errors, versions }] }));
  expect(message).toContain(`at most ${MAX_QUERY_VERSIONS}`);
  expect(source.slice(span.start, span.end)).toBe("@all");
});

test("derived offsets align with the selected historical version in series and range", async () => {
  for (const time of ["every auto", "range"]) {
    const source = `${header}derived "Error rate" @1 ${time} offset 1m`;
    const { message, span } = diagnostic(await compileBayouQL(source, context));
    expect(message).toContain("multiple");
    expect(source.slice(span.start, span.end)).toBe("1m");
    expect((await compileBayouQL(source.replace("@1", "@current"), context)).ok).toBe(true);
    expect((await compileBayouQL(source.replace("1m", "2m"), context)).ok).toBe(true);
  }
});
