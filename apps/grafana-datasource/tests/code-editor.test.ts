import { expect, test } from "bun:test";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { draftDiscovery, draftTemplateContext, prepareBayouQL, rememberCatalogIdentities } from "../src/code-authoring";
import { bayouQLCompletion } from "../src/code-completion";
import { formatBayouQL, parseBayouQL } from "../src/dsl";
import { BayouTemplating } from "../src/templating";
import type { BayouDerivedDefinitionMetadata, BayouDerivedVersionMetadata, BayouMetricDefinitionMetadata, BayouQuery } from "../src/types";
import { templateService } from "./template-service";

const ns = { id: "018f47a8-20cf-7af7-8f14-4fe57df0f001", name: "Production", isDefault: true };
const id = "018f47a8-20cf-7af7-8f14-4fe57df0f002";
const newId = "018f47a8-20cf-7af7-8f14-4fe57df0f003";
const metric: BayouMetricDefinitionMetadata = { kind: "metric", definitionId: id, namespaceId: ns.id, name: "User latency", description: null, currentVersion: 3,
  versions: [{ definitionId: id, sourceVersionId: newId, valueType: "numeric", granularitySeconds: 60, version: 3,
    labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }] }] };
const derived: BayouDerivedDefinitionMetadata = { kind: "derived_metric", definitionId: id, namespaceId: ns.id, name: "Saved share",
  status: "current", description: null, currentVersion: 2, minimumGranularitySeconds: 60, dimensions: [{ id: "current", name: "current" }], outputUnit: "%", formulaSummary: "A / B", dependencyIssues: [] };
const history: BayouDerivedVersionMetadata[] = [{ version: 1, sourceVersionId: newId, status: "current", minimumGranularitySeconds: 60,
  dimensions: [{ id: "historic", name: "historical grouping" }], outputUnit: "%", formulaSummary: "A / B", dependencyIssues: [] }];

function harness() {
  const discovery: string[] = [];
  const values: Array<{ target: BayouQuery; label: string; valueType: "numeric" | "string" }> = [];
  const templating = new BayouTemplating(templateService({ ns: ns.id, region: ["a,b", 'c") every 5m'], window: "5m" }));
  let catalog = [metric, derived];
  const datasource = {
    getNamespaces: async () => { discovery.push("namespaces"); return [ns]; },
    getQueryDefinitions: async (namespaceId: string) => { discovery.push(namespaceId); return catalog; },
    getDerivedVersions: async () => history,
    getLabelValues: async (target: BayouQuery, label: string, valueType: "numeric" | "string") => {
      values.push({ target, label, valueType });
      return ['a, v"', "android", "host-$region", "${missing}"];
    },
    applyTemplateVariables: (target: BayouQuery) => templating.query(target),
    resolveTemplate: (value: string) => templating.scalar(value),
  };
  return { datasource, discovery, values, replaceMetric: () => { catalog = [{ ...metric, definitionId: newId }, derived]; } };
}

test("prepareBayouQL parses before discovery and validates variables without saving their values", async () => {
  const { datasource, discovery } = harness();
  const catalog = { namespaces: [ns], definitions: [metric] };
  const invalid = await prepareBayouQL('namespace $ns\nmetric "User latency" {region in ()} select avg()', datasource, catalog);
  expect(invalid.ok).toBe(false);
  expect(discovery).toEqual([]);
  const valid = await prepareBayouQL(`namespace $ns\nmetric id("${id}") {region in ($region)} select avg() every $window`, datasource, catalog);
  expect(valid.ok).toBe(true);
  if (!valid.ok) throw new Error(valid.diagnostics[0]?.message);
  expect(valid.value.target).toMatchObject({ namespaceId: "$ns", filters: [{ label: "region", values: ["$region"] }], bucketSeconds: "$window" });
  expect(datasource.applyTemplateVariables(valid.value.target)).toMatchObject({ namespaceId: ns.id, filters: [{ label: "region", values: ["a,b", 'c") every 5m'] }], bucketSeconds: 300 });
  expect(valid.value.catalog.namespaceId).toBe(ns.id);
});

test("prepareBayouQL does not reuse lint discovery or silently rebind a readable selector during Apply", async () => {
  const { datasource, replaceMetric, discovery } = harness();
  const draft = draftDiscovery(datasource);
  const catalog = { namespaces: [ns], definitions: [metric] };
  const source = 'namespace "Production"\nmetric "User latency" select avg()';
  expect((await prepareBayouQL(source, datasource, catalog, draft)).ok).toBe(true);
  replaceMetric();
  expect((await prepareBayouQL(source, datasource, catalog, draft)).ok).toBe(true);
  const applied = await prepareBayouQL(source, datasource, catalog);
  expect(applied).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringContaining("now identifies a different source") }] });
  expect(discovery).toEqual(["namespaces", ns.id, "namespaces", ns.id]);
});

function completions() {
  const { datasource, values } = harness();
  const discovery = draftDiscovery(datasource);
  let time = 0;
  return { values, datasource, changeRange: () => { time++; }, async at(source: string, pos = source.length) {
    const completion = bayouQLCompletion({ ...discovery,
      labelValues: (target, label, type) => discovery.labelValues(target, label, type, new Date(time), new Date(time + 3_600_000)),
      resolveTemplate: datasource.resolveTemplate, variables: [{ value: "$region" }, { value: "$ns" }] });
    const state = EditorState.create({ doc: source });
    return completion(new CompletionContext(state, pos, true));
  } };
}

test("bayouQLCompletion scopes catalog names and suggests pinned IDs in variable namespaces", async () => {
  const { at } = completions();
  expect((await at('namespace "Prod'))?.options).toContainEqual(expect.objectContaining({ label: ns.name, apply: '"Production"' }));
  expect((await at('namespace "Production"\nmetric Use'))?.options).toContainEqual(expect.objectContaining({ label: metric.name, apply: '"User latency"' }));
  expect((await at('namespace $ns\nmetric Use'))?.options).toContainEqual(expect.objectContaining({ label: metric.name, apply: `id("${id}")` }));
  expect((await at('namespace "Production"\nmetric "User latency" @'))?.options.map(option => option.label)).toEqual(["current", "3", "all"]);
  expect((await at('namespace "Production"\nmetric "User latency" select per'))?.options).toContainEqual(expect.objectContaining({ label: "percentiles(0.99)", info: expect.any(String) }));
});

test("bayouQLCompletion discovers scoped literal values and dashboard-variable references in an incomplete predicate", async () => {
  const { at, values } = completions();
  const prefix = 'namespace "Production"\nlet A = metric "User latency" @3 {platform in ("desktop", "mobile"), region not in (';
  expect((await at(prefix + '"a'))?.options).toContainEqual(expect.objectContaining({ label: 'a, v"', apply: '"a, v\\\""' }));
  expect(values).toEqual([{ target: { refId: "BayouQL completion", namespaceId: ns.id, definitionId: id, sourceKind: "metric", version: { mode: "number", number: 3 },
    filters: [{ label: "platform", op: "in", values: ["desktop", "mobile"] }] }, label: "region", valueType: "numeric" }]);
  expect((await at(prefix + "${reg"))?.options[0]?.label).toBe("${region}");
  expect((await at(prefix + "[[reg"))?.options[0]?.label).toBe("[[region]]");
});

test("bayouQLCompletion uses historical derived dimensions, not the current definition", async () => {
  const { at } = completions();
  const prefix = 'namespace "Production"\nderived "Saved share" ';
  expect((await at(prefix + "@1 by ("))?.options.map(option => option.label)).toEqual(["historical grouping", "$region", "$ns"]);
  expect((await at(prefix + "@current by ("))?.options.map(option => option.label)).toEqual(["current", "$region", "$ns"]);
});


test("prepareBayouQL refuses a derived selector that changes during historical metadata discovery", async () => {
  const { datasource } = harness();
  const replacement = { ...derived, definitionId: newId, name: "Another equation" };
  const variables = { derived: id };
  const templating = new BayouTemplating(templateService(variables));
  datasource.applyTemplateVariables = target => templating.query(target);
  datasource.getQueryDefinitions = async () => [derived, replacement];
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<BayouDerivedVersionMetadata[]>();
  datasource.getDerivedVersions = () => { started.resolve(); return pending.promise; };
  const source = 'namespace "Production" derived $derived @1 by ("historical grouping")';
  const preparing = prepareBayouQL(source, datasource, { namespaces: [ns], definitions: [derived, replacement] });
  await started.promise;
  variables.derived = newId;
  pending.resolve(history);
  const result = await preparing;
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a diagnostic");
  const { message, span } = result.diagnostics[0]!;
  expect(message).toContain("selector changed");
  expect(source.slice(span.start, span.end)).toBe("$derived");
});

test("prepared validation detects later variable changes before consuming the result", async () => {
  const { datasource } = harness();
  const variables = { derived: id };
  const templating = new BayouTemplating(templateService(variables));
  datasource.applyTemplateVariables = target => templating.query(target);
  const result = await prepareBayouQL('namespace "Production" derived $derived @1 by ("historical grouping")', datasource,
    { namespaces: [ns], definitions: [derived] });
  if (!result.ok) throw new Error(result.diagnostics[0]?.message);
  expect(result.value.checkScope()).toBeUndefined();
  variables.derived = newId;
  expect(result.value.checkScope()?.message).toContain("variables changed during validation");
});

test("bayouQLCompletion omits unrepresentable literal references but still offers variables", async () => {
  const { at } = completions();
  const result = await at('namespace "Production"\nmetric "User latency" {region in (');
  expect(result?.options.map(option => option.label)).toEqual(['a, v"', "android", "$region", "$ns"]);
});

test("bayouQLCompletion retains global and input offsets while editing an empty predicate", async () => {
  const { at, values } = completions();
  const before = 'namespace "Production"\nlet A = metric "User latency" @current {platform in ("desktop"), region in (';
  await at(`${before})} select avg() offset 7d\nformula A\nevery auto offset 1d`, before.length);
  expect(values).toEqual([{ target: { refId: "BayouQL completion", namespaceId: ns.id, definitionId: id, sourceKind: "metric",
    version: { mode: "number", number: 3 }, filters: [{ label: "platform", op: "in", values: ["desktop"] }], offsetSeconds: 8 * 86400 }, label: "region", valueType: "numeric" }]);
});

test("bayouQLCompletion repairs an unfinished quoted filter value without consuming its query suffix", async () => {
  const prefix = 'namespace Production metric "User latency" {region in (';
  for (const [value, suffix, filters] of [
    ['"a', ')} select avg() offset 7d', []],
    ['"andr', ', "second"), platform in ("desktop")} select avg() offset 7d', [{ label: "platform", op: "in", values: ["desktop"] }]],
    ['"a', ') within a valid value")} select avg() offset 7d', []],
  ] as const) {
    const { at, values } = completions();
    const source = prefix + value + suffix;
    const result = await at(source, prefix.length + value.length);
    expect(result?.options).toContainEqual(expect.objectContaining({ label: "android", apply: '"android"' }));
    const completed = source.slice(0, result!.from) + '"android"' + source.slice(result!.to);
    const remaining = suffix.startsWith(") within") ? suffix.slice(suffix.indexOf('"') + 1) : suffix;
    expect(completed).toBe(prefix + '"android"' + remaining);
    expect(parseBayouQL(completed).ok).toBe(true);
    expect(values[0]?.target).toMatchObject({ filters, offsetSeconds: 7 * 86400 });
  }
});

test("bayouQLCompletion falls back to a safe range if discovery fails after recovering a quoted value", async () => {
  const { at, datasource } = completions();
  datasource.getLabelValues = async () => { throw new Error("Discovery failed"); };
  const prefix = 'namespace Production metric "User latency" {region in ("';
  const suffix = ')} select avg() offset 7d';
  const result = await at(prefix + suffix, prefix.length);
  expect(result?.options.map(option => option.label)).toEqual(["$region", "$ns"]);
  expect(result?.from).toBe(prefix.length - 1);
  expect(result?.to).toBe(prefix.length);
});

test("bayouQLCompletion offers @all only within the query version bound", async () => {
  const { datasource } = harness();
  for (const count of [MAX_QUERY_VERSIONS, MAX_QUERY_VERSIONS + 1]) {
    datasource.getQueryDefinitions = async () => [{ ...metric, versions: Array.from({ length: count }, (_, i) => ({ ...metric.versions[0]!, version: i + 1 })) }];
    const complete = bayouQLCompletion({ ...draftDiscovery(datasource), labelValues: datasource.getLabelValues, resolveTemplate: datasource.resolveTemplate, variables: [] });
    const source = 'namespace "Production" metric "User latency" @';
    const result = await complete(new CompletionContext(EditorState.create({ doc: source }), source.length, true));
    expect(result?.options.some(option => option.label === "all")).toBe(count === MAX_QUERY_VERSIONS);
  }
});

test("rememberCatalogIdentities preserves the original selectors when undo revisits text from before cross-namespace Format", async () => {
  const { datasource } = harness();
  const staging = { ...ns, name: "Staging", id: "018f47a8-20cf-7af7-8f14-4fe57df0f004" };
  const other = { ...metric, namespaceId: staging.id };
  let liveMetric = metric;
  datasource.getNamespaces = async () => [ns, staging];
  datasource.getQueryDefinitions = async namespace => namespace === ns.id ? [liveMetric] : [other];
  const initialCatalog = { namespaces: [ns, staging], definitions: [metric] };
  const original = formatBayouQL({ refId: "A", namespaceId: ns.id, definitionId: id, aggregations: [{ kind: "avg" }] }, { catalog: initialCatalog });
  if (!original.ok) throw new Error(original.diagnostics[0]?.message);
  const formatted = await prepareBayouQL('namespace Staging metric "User latency" select sum()', datasource, initialCatalog);
  if (!formatted.ok) throw new Error(formatted.diagnostics[0]?.message);
  const priorCatalog = rememberCatalogIdentities(initialCatalog, formatted.value.catalog);
  liveMetric = { ...metric, definitionId: newId };
  expect((await prepareBayouQL(original.value, datasource, priorCatalog))).toMatchObject({
    ok: false, diagnostics: [{ message: expect.stringContaining("now identifies a different source") }],
  });
  const source = 'namespace Production metric User';
  const completion = await bayouQLCompletion({ ...draftDiscovery(datasource), priorCatalog,
    labelValues: datasource.getLabelValues, resolveTemplate: datasource.resolveTemplate, variables: [] })(
    new CompletionContext(EditorState.create({ doc: source }), source.length, true));
  expect(completion?.options).toContainEqual(expect.objectContaining({ label: metric.name, apply: `id("${newId}")` }));
});

test("bayouQLCompletion shares label discovery across prefixes but invalidates on resolved discovery context changes", async () => {
  const { at, values, datasource, changeRange } = completions();
  const selections = { platform: ["desktop", "mobile"] };
  const templating = new BayouTemplating(templateService(selections));
  datasource.applyTemplateVariables = target => templating.query(target);
  datasource.resolveTemplate = value => templating.scalar(value);
  datasource.getQueryDefinitions = async () => [{ ...metric, versions: [...metric.versions, { ...metric.versions[0]!, version: 2 }] }];
  const completion = (partial: string, version = 3, offset = "0s", label = "region") => {
    const before = `namespace Production metric "User latency" @${version} {platform in ($platform), ${label} in ("${partial}`;
    return at(`${before}")} select avg() offset ${offset}`, before.length);
  };
  const backend = datasource.getLabelValues;
  const hold = Promise.withResolvers<string[]>();
  datasource.getLabelValues = async (target, label, type) => {
    await backend(target, label, type);
    return hold.promise;
  };
  const matching = Promise.all([completion("a"), completion("and")]);
  await Bun.sleep(0);
  expect(values).toHaveLength(1);
  hold.resolve(["android", "a,b"]);
  const [first, second] = await matching;
  expect(first?.options.map(option => option.label)).toEqual(["android", "a,b"]);
  expect(second?.options.map(option => option.label)).toEqual(["android"]);
  await completion("andr");
  expect(values).toHaveLength(1);
  selections.platform = ["console", "handheld"];
  await completion("andr");
  expect(values).toHaveLength(2);
  await completion("andr", 2);
  expect(values).toHaveLength(3);
  await completion("andr", 2, "1d");
  expect(values).toHaveLength(4);
  await completion("andr", 2, "1d", "platform");
  expect(values).toHaveLength(5);
  changeRange();
  await completion("andr", 2, "1d", "platform");
  expect(values).toHaveLength(6);
});

test("draftDiscovery retries failed label-value requests in the same context", async () => {
  const { datasource } = harness();
  let calls = 0;
  datasource.getLabelValues = async () => {
    if (++calls === 1) throw new Error("Temporary failure");
    return ["desktop"];
  };
  const discovery = draftDiscovery(datasource);
  const fetch = () => discovery.labelValues({ refId: "A", namespaceId: ns.id, definitionId: id }, "platform", "numeric", new Date(0), new Date(1));
  await expect(fetch()).rejects.toThrow("Temporary failure");
  expect(await fetch()).toEqual(["desktop"]);
  expect(calls).toBe(2);
});

test("bayouQLCompletion replaces existing function calls without touching the surrounding query", async () => {
  const { at } = completions();
  const metricPrefix = 'namespace Production metric "User latency" select ';
  const analysisPrefix = 'namespace Production let A = metric "User latency" @3 select sum() analysis ';
  const cases = [
    { prefix: metricPrefix, partial: "av", suffix: "() by (region)", label: "avg()", expectedTail: " by (region)" },
    { prefix: `${metricPrefix}sum(), `, partial: "per", suffix: " (0.5, 0.95) range", label: "percentiles(0.99)", expectedTail: " range" },
    { prefix: analysisPrefix, partial: "tre", suffix: "(A) slope every 5m", label: "trend(A) slope", expectedTail: " every 5m" },
  ];
  for (const { prefix, partial, suffix, label, expectedTail } of cases) {
    const source = prefix + partial + suffix;
    const suggestion = await at(source, prefix.length + partial.length);
    expect(suggestion?.options.map(option => option.label)).toContain(label);
    const next = source.slice(0, suggestion!.from) + label + source.slice(suggestion!.to);
    expect(next).toBe(prefix + label + expectedTail);
    expect(parseBayouQL(next).ok).toBe(true);
  }
});

test("draftTemplateContext detects draft-only variables recovering and changing multi-value selections without source edits", async () => {
  const { datasource } = harness();
  const variables: Record<string, string[]> = {};
  const templating = new BayouTemplating(templateService(variables));
  datasource.applyTemplateVariables = target => templating.query(target);
  const source = 'namespace Production metric "User latency" {platform in ("\\u0024draftOnly")} select avg()';
  const parsed = parseBayouQL(source);
  const context = () => draftTemplateContext(parsed, datasource);
  const prior = { namespaces: [ns], definitions: [metric] };
  const unresolved = context();
  expect(await prepareBayouQL(source, datasource, prior)).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringContaining("Unresolved dashboard variable $draftOnly") }] });
  variables.draftOnly = ["desktop", "mobile"];
  const first = context();
  expect(first).not.toBe(unresolved);
  expect((await prepareBayouQL(source, datasource, prior)).ok).toBe(true);
  variables.draftOnly = ["console", "handheld"];
  expect(context()).not.toBe(first);
});
