import { expect, test } from "bun:test";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { draftDiscovery, prepareBayouQL } from "../src/code-authoring";
import { bayouQLCompletion } from "../src/code-completion";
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
  const completion = bayouQLCompletion({ ...draftDiscovery(datasource), labelValues: datasource.getLabelValues,
    resolveTemplate: datasource.resolveTemplate, variables: [{ value: "$region" }, { value: "$ns" }] });
  return { values, async at(source: string, pos = source.length) {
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
