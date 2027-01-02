import { expect, mock, test } from "bun:test";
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
    labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }, { name: "not", path: "not" }] }] };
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
    getLabelValues: async (target: BayouQuery, label: string, valueType: "numeric" | "string", _from?: Date) => {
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
  const { datasource, values, discovery: requests } = harness();
  const discovery = draftDiscovery(datasource);
  let time = 0;
  return { values, datasource, requests, changeRange: () => { time++; }, async at(source: string, pos = source.length) {
    const completion = bayouQLCompletion({ ...discovery,
      labelValues: (target, label, type) => discovery.labelValues(target, label, type, new Date(time), new Date(time + 3_600_000)),
      resolveTemplate: datasource.resolveTemplate, variables: [{ value: "$region" }, { value: "$ns" }] });
    const state = EditorState.create({ doc: source });
    return completion(new CompletionContext(state, pos, true));
  } };
}

test("bayouQLCompletion uses compiler spans across cursor positions in valid queries", async () => {
  const { at } = completions();
  const metricHead = 'namespace Production metric "User latency" ';
  const filterHead = `${metricHead}{region in (`;
  const analysisHead = 'namespace Production let A = metric "User latency" @3 select count() analysis ';
  for (const [head, name, argumentsText, suffix, label] of [
    ['namespace ', '"Prod metric \\"quote\\""', '', ' metric "User latency" select avg()', ns.name],
    ['namespace Production metric ', '"User latency"', '', ' @3 {region in ("EU")} select avg()', metric.name],
    [filterHead, '"a, v\\""', '', ', ")second 🧪")} select avg() offset 7d', 'a, v"'],
    [filterHead, '${region:join:),}', '', '), platform in (EU)} select avg()', '${region}'],
    [filterHead, '[[region:join:,]]', '', '), platform in (EU)} select avg()', '[[region]]'],
    [`${metricHead}select sum(), `, 'percentiles', '(0.5, 0.95)', ' by (region) range', 'percentiles(0.99)'],
    [analysisHead, 'trend', '(A) time_to_threshold threshold - 1.25e+2', ' every 5m legend "slope"', 'trend(A) slope'],
  ]) {
    const source = head + name + argumentsText + suffix;
    expect(parseBayouQL(source).ok, source).toBe(true);
    let offered = 0;
    for (let cursor = head.length; cursor <= head.length + name.length; cursor++) {
      const result = await at(source, cursor);
      if (!result?.options.some(option => option.label === label)) continue;
      offered++;
      expect([result.from, source.slice(result.to)], `${source} at ${cursor}`).toEqual([head.length, suffix]);
    }
    expect(offered, source).toBeGreaterThan(1);
  }
});

test("bayouQLCompletion replaces a complete pinned selector or declines an unparsed ID call", async () => {
  const { at } = completions();
  for (const [head, pin, suffix, label] of [
    ["namespace ", ns.id, ' metric "User latency" select avg()', ns.name],
    ["namespace Production metric ", id, ' @3 {region in (EU)} select avg()', metric.name],
    ["namespace Production derived ", id, ' @1 by ("historical grouping")', derived.name],
    ["namespace Production let A = metric ", id, ' @3 select avg() formula A', metric.name],
    ["namespace Production metric ", "$metric", ' @3 select avg()', metric.name],
  ]) {
    const selector = `id(${JSON.stringify(pin)})`;
    const source = head + selector + suffix;
    const result = await at(source, head.length);
    expect(result?.options.map(option => option.label)).toContain(label);
    expect([result?.from, result?.to]).toEqual([head.length, head.length + selector.length]);
    const completed = source.slice(0, result!.from) + JSON.stringify(label) + source.slice(result!.to);
    expect(completed).toBe(head + JSON.stringify(label) + suffix);
    expect(parseBayouQL(completed).ok).toBe(true);
    expect(await at(source + ' unfinished', head.length)).toBeNull();
  }
});

test("bayouQLCompletion never replaces the suffix of an invalid draft across cursor positions", async () => {
  const { at } = completions();
  const metricHead = 'namespace Production metric "User latency" ';
  const filterHead = `${metricHead}{region in (`;
  let offered = 0;
  for (const [head, draft, suffix] of [
    ['namespace ', '"Production', ' metric "User latency" select'],
    ['namespace Production metric ', '"User latency"', ' @3 {region in ("EU")} select'],
    [filterHead, '"and', ', "second"), platform in ("desktop")} select'],
    [filterHead, '${region:join:,', '), platform in (${region})} select'],
    [filterHead, '[[region:join:,', '), platform in ([[region]])} select'],
    [`${metricHead}select `, 'per', '(0.5, 0.95) by (region)'],
    [`${metricHead}select sum(), `, 'av', '() range'],
    ['namespace Production let A = metric "User latency" @3 select count() analysis ', 'tre', '(A) slope every 5m legend "Keep"'],
  ]) {
    const source = head + draft + suffix;
    expect(parseBayouQL(source).ok, source).toBe(false);
    for (let cursor = head.length; cursor <= head.length + draft.length; cursor++) {
      const result = await at(source, cursor);
      if (!result) continue;
      offered++;
      expect(result.from, `${source} at ${cursor}`).toBeGreaterThanOrEqual(head.length);
      expect(result.to, `${source} at ${cursor}`).toBe(cursor);
    }
  }
  expect(offered).toBeGreaterThan(0);
});

test("bayouQLCompletion scopes catalog names and suggests pinned IDs in variable namespaces", async () => {
  const { at } = completions();
  expect((await at('namespace "Prod'))?.options).toContainEqual(expect.objectContaining({ label: ns.name, apply: '"Production"' }));
  expect((await at('namespace "Production"\nmetric Use'))?.options).toContainEqual(expect.objectContaining({ label: metric.name, apply: '"User latency"' }));
  expect((await at('namespace $ns\nmetric Use'))?.options).toContainEqual(expect.objectContaining({ label: metric.name, apply: `id("${id}")` }));
  expect((await at('namespace "Production"\nmetric "User latency" @'))?.options.map(option => option.label)).toEqual(["current", "3", "all"]);
  expect((await at('namespace "Production"\nmetric "User latency" select per'))?.options).toContainEqual(expect.objectContaining({ label: "percentiles(0.99)", info: expect.any(String) }));
});

test("bayouQLCompletion separates word insertions from a keyword when replacing a quoted token", async () => {
  const { at, datasource } = completions();
  datasource.getNamespaces = async () => [ns, { ...ns, id: newId }];
  for (const [head, quoted, suffix, label, insertion] of [
    ['namespace', '"Production"', ' metric "User latency" select sum()', ns.name, ` id("${ns.id}")`],
    ['namespace $ns metric', '"User latency"', ' @3 {region in (EU)} select sum()', metric.name, ` id("${id}")`],
    ['namespace Production metric "User latency" select sum() every', '"5m"', 'offset 1d', 'auto', ' auto '],
  ]) {
    const source = head + quoted + suffix;
    expect(parseBayouQL(source).ok).toBe(true);
    const result = await at(source, head.length + 1);
    const option = result?.options.find(option => option.label === label);
    expect(option?.apply).toBe(insertion);
    const completed = source.slice(0, result!.from) + option!.apply + source.slice(result!.to);
    expect(completed).toBe(head + insertion + suffix);
    expect(parseBayouQL(completed).ok).toBe(true);
  }
});

test("bayouQLCompletion matches partial JSON strings with spaces, commas, and escapes", async () => {
  const { at, datasource } = completions();
  const metricHead = 'namespace Production metric ';
  expect((await at(metricHead + '"User l'))?.options.map(option => option.label)).toContain(metric.name);
  datasource.getLabelValues = async () => ['a, v" end', 'a, v\\ end', 'android'];
  const filterHead = metricHead + '"User latency" {region in (';
  for (const [prefix, labels] of [
    ['"a, v', ['a, v" end', 'a, v\\ end']],
    ['"a, v\\" ', ['a, v" end']],
    ['"a, v\\\\ ', ['a, v\\ end']],
    ['"a, \\u0076', ['a, v" end', 'a, v\\ end']],
    ['"a, \\u00', ['a, v" end', 'a, v\\ end']],
  ] as const) {
    const source = filterHead + prefix;
    const result = await at(source);
    expect(result?.options.map(option => option.label)).toEqual([...labels]);
    expect([result?.from, result?.to]).toEqual([filterHead.length, source.length]);
  }
  expect(await at(filterHead + '"a\\q')).toBeNull();
});

test("bayouQLCompletion preserves the suffix of lexically unambiguous selectors", async () => {
  const { at } = completions();
  const statements = [
    ['namespace ', 'Prod', '', ' metric "User latency" @3 {region in (EU)} select avg()', ns.name, '"Production"'],
    ['namespace ', '"Prod', '', ' metric Usage select avg()', ns.name, '"Production"'],
    ['namespace ', '"Prod', 'uction metric"', ' metric "User latency" select avg()', ns.name, '"Production"'],
    ['namespace Production derived ', '"Sav', '', ' @1 {region in (EU)} range', derived.name, '"Saved share"'],
    ['namespace Production metric ', '"Us', 'er latency"', ' @3 {region in (EU)} select avg()', metric.name, '"User latency"'],
    ['namespace Production metric ', '[[reg', '', ' @3 {region in (EU)} select avg()', '[[region]]', '[[region]]'],
    ['namespace Production metric ', '${reg', '', ' @3 select avg()', '${region}', '${region}'],
    ['namespace Production metric ', '${reg', 'ion:join:,}', ' @3 {region in (EU)} select avg()', '${region}', '${region}'],
  ] as const;
  for (const [head, prefix, tail, suffix, label, insertion] of statements) {
    const source = head + prefix + tail + suffix;
    const result = await at(source, head.length + prefix.length);
    expect(result?.options.map(option => option.label) ?? [], source).toContain(label);
    const completed = source.slice(0, result!.from) + insertion + source.slice(result!.to);
    expect(completed).toBe(head + insertion + suffix);
    expect(parseBayouQL(completed).ok).toBe(true);
  }
});

test("bayouQLCompletion declines a formatted selector that borrows a predicate's closing delimiter", async () => {
  const { at } = completions();
  const head = "namespace Production metric ";
  for (const [prefix, tail] of [
    ['${reg', 'ion:join:, @3 {region in ("EU")} select count()'],
    ['[[reg', 'ion:join:, @3 {region in ([[ns]])} select count()'],
  ]) {
    expect(await at(head + prefix + tail, head.length + prefix.length)).toBeNull();
  }
  for (const token of ['${reg @3 {region in (EU)}', '${reg @3 {}', '${reg {region}', '${reg @3}', '[[reg @3 {]]',
    '${reg:raw@3{}', '${reg:raw@current{}', '${reg:raw@all{}', '[[reg:raw@3{]]', '[[__user.login:join:@{]]']) {
    const source = head + token + ' select avg()';
    expect(parseBayouQL(source).ok).toBe(true);
    expect(await at(source, head.length + 5)).toBeNull();
  }
  for (const token of ['${__user.login}', '${reg:join:),}', '${reg:join:@3}', '[[__user.login:join:@]]']) {
    const suffix = ' @3 select avg()';
    const source = head + token + suffix;
    expect(parseBayouQL(source).ok).toBe(true);
    const result = await at(source, head.length);
    expect(result?.options.map(option => option.label)).toContain(metric.name);
    expect(source.slice(result!.to)).toBe(suffix);
  }
});

test("bayouQLCompletion declines selector edits when a quoted token crosses the draft cursor", async () => {
  const { at, requests } = completions();
  for (const [before, suffix] of [
    ['namespace "Prod', '\nmetric "User latency" select avg()'],
    ['namespace Production metric "Us', ' @3 {region in ("EU")} select'],
    ['namespace Production metric "Us', 'er @1 latency" @3 {region in (EU)} select'],
    ['namespace Production metric "Us', ' @3 {region in ("select avg()")} select'],
  ]) {
    expect(await at(before + suffix, before.length)).toBeNull();
  }
  expect(requests).toEqual([]);
});

test("bayouQLCompletion distinguishes format arguments from a borrowed predicate brace", async () => {
  const { at } = completions();
  const head = 'namespace Production metric "User latency" {region in (';
  for (const [prefix, tail, label, complete] of [
    ['${reg', 'ion:join:,}', '${region}', true],
    ['${reg', 'ion:join:,', '${region}', false],
    ['[[reg', 'ion:join:,]]', '[[region]]', true],
  ] as const) {
    const pos = head.length + prefix.length;
    for (const select of ['select avg()', 'select']) {
      const source = head + prefix + tail + `)} ${select}`;
      const valid = complete && select === 'select avg()';
      expect(parseBayouQL(source).ok).toBe(valid);
      const result = await at(source, pos);
      if (valid) {
        expect(result?.options.map(option => option.label)).toContain(label);
        expect(result?.to).toBe(pos + tail.length);
      } else {
        expect(result).toBeNull();
      }
    }
  }
});

test("bayouQLCompletion preserves later predicates and EOF after formatted variables", async () => {
  const { at } = completions();
  const head = 'namespace Production derived "Saved share" {current in (';
  const partial = "${reg";
  const cursor = head.length + partial.length;
  for (const tail of ["ion:join:,), platform in (${platform})}", "ion:join:,), platform in (EU)}", "ion:join:,), platform in (EU}"]) {
    expect(await at(head + partial + tail, cursor)).toBeNull();
  }
  expect(await at(`${head}[[region:join:,), platform in ([[platform]])}`, cursor)).toBeNull();
  const source = head + partial + "ion:join:,)}";
  expect(await at(source, cursor)).toBeNull();

  for (const tail of ["ion:join:)}", "ion:join:),}"]) {
    const suffix = "), platform in (${platform})}";
    const complete = head + partial + tail + suffix;
    expect(parseBayouQL(complete).ok).toBe(true);
    const suggestion = await at(complete, cursor);
    expect(suggestion?.options.map(option => option.label)).toContain("${region}");
    expect(complete.slice(suggestion!.to)).toBe(suffix);
  }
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

test("bayouQLCompletion distinguishes the label named not from the negation operator", async () => {
  const { at, values } = completions();
  const head = 'namespace Production metric "User latency" {';
  for (const predicate of ["not in (", "platform in (desktop), not in (", "region not in (", "not not in ("]) {
    const source = head + predicate + ")} select avg()";
    expect((await at(source, head.length + predicate.length))?.options.map(option => option.label)).toContain("android");
  }
  expect(values.map(({ label }) => label)).toEqual(["not", "not", "region", "not"]);
});

test("bayouQLCompletion replaces predicate labels without replacing in or not in", async () => {
  const { at } = completions();
  const head = 'namespace Production metric "User latency" {';
  for (const [label, operator] of [["region", "not in"], ["region", "in"], ["not", "not in"], ["not", "in"]]) {
    for (const select of ["avg()", ""]) {
      const prefix = head + `platform in (desktop), ${label} `;
      const source = prefix + `${operator} (EU)} select ${select}`;
      for (const keyword of operator.split(" ")) {
        expect(await at(source, prefix.length + operator.indexOf(keyword))).toBeNull();
      }
      const suggestion = await at(source, prefix.length - 1);
      expect(suggestion?.options.map(option => option.label)).toContain(label);
      expect([suggestion?.from, suggestion?.to]).toEqual([prefix.length - label.length - 1, prefix.length - 1]);
    }
  }
  expect((await at(head))?.options.map(option => option.label)).toContain("not");
  const afterSeparator = `${head}region not in (EU), `;
  expect((await at(afterSeparator))?.options.map(option => option.label)).toContain("not");
  expect(await at(`${afterSeparator} } select`, afterSeparator.length)).toBeNull();
});

test("bayouQLCompletion distinguishes quoted predicate-label boundaries from value boundaries", async () => {
  const { at, values } = completions();
  const head = 'namespace Production metric "User latency" {';
  for (const label of ['"reg"', '"reg']) {
    for (const operator of ["in", "not in"]) {
      const suffix = ` ${operator} (EU)} select`;
      const source = head + label + suffix;
      const result = await at(source, head.length + label.length);
      const option = result?.options.find(option => option.label === "region");
      expect(option?.apply).toBe('"region"');
      expect([result?.from, result?.to]).toEqual([head.length, head.length + label.length]);
      expect(source.slice(result!.to)).toBe(suffix);
      expect(parseBayouQL(source.slice(0, result!.from) + option!.apply + suffix + " avg()").ok).toBe(true);
    }
  }
  expect(values).toEqual([]);
});

test("bayouQLCompletion uses historical derived dimensions, not the current definition", async () => {
  const { at } = completions();
  const prefix = 'namespace "Production"\nderived "Saved share" ';
  expect((await at(prefix + "@1 by ("))?.options.map(option => option.label)).toEqual(["historical grouping", "$region", "$ns"]);
  expect((await at(prefix + "@current by ("))?.options.map(option => option.label)).toEqual(["current", "$region", "$ns"]);
});


test("bayouQLCompletion uses the selected derived version's analysis time mode for label discovery", async () => {
  const { at, values, datasource } = completions();
  datasource.getDerivedVersions = async () => history.map(version => ({ ...version, analysis: { timeMode: "series", notices: [] } }));
  const prefix = 'namespace Production derived "Saved share" ';
  expect((await at(`${prefix}@1 {"historical grouping" in (`))?.options.map(option => option.label)).toContain("android");
  expect(values[0]?.target).toMatchObject({ version: { mode: "number", number: 1 }, discoveryTimeMode: "series" });
  expect((await at(`${prefix}@current {current in (`))?.options.map(option => option.label)).toContain("android");
  expect(values[1]?.target).toMatchObject({ version: { mode: "number", number: 2 }, discoveryTimeMode: "range" });
});

test("bayouQLCompletion only discovers label values for queryable derived shapes", async () => {
  const issue = { slot: 0, alias: "a", issue: "unavailable" as const };
  const head = 'namespace Production derived "Saved share" ';
  const unavailable = completions();
  unavailable.datasource.getQueryDefinitions = async () => [{ ...derived, dependencyIssues: [issue] }];
  unavailable.datasource.getDerivedVersions = async () => history.map(version => ({ ...version, dependencyIssues: [issue] }));
  for (const source of [`${head}@current {current in (`, `${head}@1 {"historical grouping" in (`]) {
    expect((await unavailable.at(source))?.options.map(option => option.label)).toEqual(["$region", "$ns"]);
  }
  expect(unavailable.values).toEqual([]);

  const queryable = completions();
  queryable.datasource.getQueryDefinitions = async () => [{ ...derived, status: "disabled", dependencyIssues: [{ ...issue, issue: "disabled" }] }];
  queryable.datasource.getDerivedVersions = async () => history.map(version => ({ ...version, status: "disabled", dependencyIssues: [{ ...issue, issue: "superseded" }] }));
  for (const source of [`${head}@current {current in (`, `${head}@1 {"historical grouping" in (`]) {
    expect((await queryable.at(source))?.options.map(option => option.label)).toContain("android");
  }
  expect(queryable.values.map(({ target }) => target.version)).toEqual([{ mode: "number", number: 2 }, { mode: "number", number: 1 }]);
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

test("bayouQLCompletion pins standalone current discovery and preserves historical and all selectors", async () => {
  const { at, values, datasource } = completions();
  datasource.getQueryDefinitions = async () => [{ ...metric, versions: [{ ...metric.versions[0]!, version: 2 }, ...metric.versions] }];
  const selector = 'namespace Production metric "User latency"';
  for (const version of ["", " @current", " @3", " @2", " @all"]) {
    expect((await at(`${selector}${version} {region in (`))?.options.map(option => option.label)).toContain("android");
  }
  expect(values.map(({ target }) => target.version)).toEqual([
    { mode: "number", number: 3 }, { mode: "number", number: 2 }, { mode: "all" },
  ]); // Implicit current, explicit current, and a pin to the same version share a lookup.
});

test("bayouQLCompletion retains global and input offsets while editing an empty predicate", async () => {
  const { at, values } = completions();
  const before = 'namespace "Production"\nlet A = metric "User latency" @current {platform in ("desktop"), region in (';
  await at(`${before})} select avg() offset 7d\nformula A\nevery auto offset 1d`, before.length);
  expect(values).toEqual([{ target: { refId: "BayouQL completion", namespaceId: ns.id, definitionId: id, sourceKind: "metric",
    version: { mode: "number", number: 3 }, filters: [{ label: "platform", op: "in", values: ["desktop"] }], offsetSeconds: 8 * 86400 }, label: "region", valueType: "numeric" }]);
});

test("bayouQLCompletion treats resolved blank offset variables as zero without dropping other offsets", async () => {
  const cases = [
    ['namespace Production metric "User latency" {region in (', ')} select avg() offset $blank', 0],
    ['namespace Production let A = metric "User latency" @3 {region in (', ')} select avg() offset $blank formula A offset 1d', 1],
    ['namespace Production let A = metric "User latency" @3 {region in (', ')} select avg() offset 7d formula A offset "$blank"', 7],
    ['namespace Production let A = metric "User latency" @3 {region in (', ')} select avg() offset 7d formula A offset $missing', undefined],
    ['namespace Production metric "User latency" {region in (', ')} select avg() offset $invalid', undefined],
    ['namespace Production metric "User latency" {region in (', ')} select avg() offset ""', undefined],
  ] as const;
  for (const [before, suffix, days] of cases) {
    const { at, values, datasource } = completions();
    const templating = new BayouTemplating(templateService({ blank: "", invalid: "never" }));
    datasource.resolveTemplate = value => templating.scalar(value);
    const result = await at(before + suffix, before.length);
    if (days === undefined) {
      expect(result?.options.map(option => option.label) ?? []).not.toContain("android");
      expect(values).toEqual([]);
    } else {
      expect(result?.options.map(option => option.label)).toContain("android");
      expect(values).toHaveLength(1);
      expect(values[0]?.target.offsetSeconds).toBe(days ? days * 86400 : undefined);
    }
  }
});

test("bayouQLCompletion declines discovery when other clauses leave the selected input scope uncertain", async () => {
  const { at, values, requests } = completions();
  const before = 'namespace Production let A = metric "User latency" @3 {region in (';
  const chart = '), platform in ("desktop")} select avg() offset 7d';
  for (const rest of ['', ' formula', ' analysis trend(A)', ' formula (A + every auto offset 1d',
    ' let B = metric "User latency" @3 {not in (mobile)} select avg() offset 2d formula A + offset 1d']) {
    expect(await at(before + chart + rest, before.length)).toBeNull();
  }
  expect(requests).toEqual([]);
  expect(values).toEqual([]);
});

test("bayouQLCompletion declines malformed lists and suffixes instead of repairing discovery scope", async () => {
  const { at, values, requests } = completions();
  for (const [value, suffix] of [
    ['', '), platform in ()} select avg() offset 7d'],
    ['', '), platform in (desktop)} select avg() offset'],
    ['', '), platform in (desktop)} select avg( offset 7d'],
    [', "a', '), platform in ("desktop")} select avg() offset 7d'],
    [', "a', '), platform in (desktop)} select avg() offset 7d'],
    ['"a', ', second, ), platform in (desktop)} select avg() offset 7d'],
    ['first, , "a', '), platform in (desktop)} select avg() offset 7d'],
  ]) {
    const before = `namespace Production metric "User latency" @3 {region in (${value}`;
    expect(await at(before + suffix, before.length)).toBeNull();
  }
  expect(requests).toEqual([]);
  expect(values).toEqual([]);
});

test("bayouQLCompletion preserves predicates and offsets after a genuinely unfinished quoted value", async () => {
  const head = 'namespace Production metric "User latency" {region in (';
  for (const [value, suffix, filters] of [
    ['"a', ')} select avg() offset 7d', []],
    ['"andr', ', second), platform in (desktop)} select avg() offset 7d', [{ label: "platform", op: "in", values: ["desktop"] }]],
  ] as const) {
    const { at, values } = completions();
    const source = head + value + suffix;
    const result = await at(source, head.length + value.length);
    expect(result?.options).toContainEqual(expect.objectContaining({ label: "android", apply: '"android"' }));
    expect([result?.from, result?.to]).toEqual([head.length, head.length + value.length]);
    const completed = source.slice(0, result!.from) + '"android"' + source.slice(result!.to);
    expect(completed).toBe(head + '"android"' + suffix);
    expect(parseBayouQL(completed).ok).toBe(true);
    expect(values[0]?.target).toMatchObject({ filters, offsetSeconds: 7 * 86400 });
  }
});

test("bayouQLCompletion keeps the parsed quote boundary for punctuation-led values", async () => {
  const { at } = completions();
  const head = 'namespace Production metric "User latency" {region in (';
  const prefix = '"a';
  for (const [tail, suffix] of [[',"', ', ",second")} select count()'], [')"', ', ")second")} select count()']]) {
    const source = head + prefix + tail + suffix;
    const result = await at(source, head.length + prefix.length);
    expect(result?.options).toContainEqual(expect.objectContaining({ label: "android", apply: '"android"' }));
    expect(source.slice(0, result!.from) + '"android"' + source.slice(result!.to)).toBe(head + '"android"' + suffix);
  }
});

test("bayouQLCompletion never treats punctuation inside a complete quoted value as a draft boundary", async () => {
  const { at, values, requests } = completions();
  const before = 'namespace Production metric "User latency" {region in ("a';
  for (const suffix of [
    '), b")} select',
    ',b", )} select count()',
    ', "second"), platform in ("desktop")} select avg() offset 7d',
    '), "display name" not in (")east")} select count()',
  ]) {
    expect(await at(before + suffix, before.length)).toBeNull();
  }
  expect(requests).toEqual([]);
  expect(values).toEqual([]);

  const validTail = '), b"), platform in (desktop)} select avg() offset 7d';
  const source = before + validTail;
  const result = await at(source, before.length);
  expect(result?.options.map(option => option.label)).toContain("android");
  expect(source.slice(result!.to)).toBe('), platform in (desktop)} select avg() offset 7d');
  expect(values[0]?.target).toMatchObject({ filters: [{ label: "platform", op: "in", values: ["desktop"] }], offsetSeconds: 7 * 86400 });
});

test("bayouQLCompletion keeps the parser-established edit range if value discovery fails", async () => {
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

test("bayouQLCompletion indexes prior identities once per snapshot without merging namespaces or kinds", async () => {
  const { datasource } = harness();
  const unchanged = { ...metric, name: "Unchanged" };
  const reused = { ...metric, name: "Reused", definitionId: newId };
  const ambiguous = { ...metric, name: "Ambiguous" };
  const shared = { ...metric, name: "Shared" };
  datasource.getQueryDefinitions = async () => [unchanged, reused, ambiguous, { ...ambiguous, definitionId: newId }, shared];
  let reads = 0;
  const baseline = Array.from({ length: 300 }, (_, i) => ({ ...metric, get name() { reads++; return `Historic ${i}`; } }));
  const priorCatalog = { namespaces: [ns], definitions: [...baseline, unchanged, { ...reused, definitionId: id }, reused,
    { ...shared, namespaceId: newId, definitionId: newId }, { ...derived, name: shared.name, definitionId: newId }] };
  const discovery = draftDiscovery(datasource);
  const source = 'namespace Production metric ';
  for (let repeat = 0; repeat < 2; repeat++) {
    const result = await bayouQLCompletion({ ...discovery, priorCatalog, labelValues: datasource.getLabelValues,
      resolveTemplate: datasource.resolveTemplate, variables: [] })(new CompletionContext(EditorState.create({ doc: source }), source.length, true));
    expect(result?.options.map(({ apply }) => apply)).toEqual(['"Unchanged"', `id("${newId}")`, `id("${id}")`, `id("${newId}")`, '"Shared"']);
  }
  expect(reads).toBe(baseline.length);
});

test("bayouQLCompletion suppresses dependent discovery for reassigned readable selectors", async () => {
  const { datasource, discovery, values } = harness();
  const replacementNamespace = { ...ns, id: newId };
  const replacementMetric = { ...metric, definitionId: newId };
  const replacementDerived = { ...derived, definitionId: newId };
  let liveNamespace = ns;
  datasource.getNamespaces = async () => [liveNamespace];
  datasource.getQueryDefinitions = async namespaceId => {
    discovery.push(namespaceId);
    return [{ ...replacementMetric, namespaceId }, { ...replacementDerived, namespaceId }];
  };
  const versions = mock(async () => history);
  datasource.getDerivedVersions = versions;
  const prior = { namespaces: [ns], definitions: [metric, derived] };
  const at = (source: string, priorCatalog = prior) => bayouQLCompletion({ ...draftDiscovery(datasource), priorCatalog,
    labelValues: datasource.getLabelValues,
    resolveTemplate: value => value === "$ns" ? liveNamespace.id : value === "$definition" ? newId : value,
    variables: [],
  })(new CompletionContext(EditorState.create({ doc: source }), source.length, true));

  for (const suffix of ['metric "User latency" @', 'metric "User latency" @3 {', 'metric "User latency" @3 {region in (',
    'derived "Saved share" @', 'derived "Saved share" @1 by (', 'derived "Saved share" @1 {"historical grouping" in (']) {
    expect(await at(`namespace Production ${suffix}`)).toBeNull();
  }
  expect(versions).not.toHaveBeenCalled();
  expect(values).toEqual([]);
  expect((await at(`namespace Production derived id("${newId}") @`))?.options.map(option => option.label)).toEqual(["current", "1"]);
  expect((await at('namespace Production metric "User latency" @3 {region in (',
    { namespaces: [ns], definitions: [{ ...metric, namespaceId: newId }, { ...derived, name: metric.name }] }))?.options.map(option => option.label)).toContain("android");

  liveNamespace = replacementNamespace;
  discovery.length = 0;
  expect(await at('namespace Production metric ')).toBeNull();
  expect(await at(`namespace Production metric id("${newId}") @3 {region in (`)).toBeNull();
  expect(discovery).toEqual([]);
  for (const selector of [`id("${newId}")`, "$ns", 'id("$ns")']) {
    expect((await at(`namespace ${selector} metric $definition @3 {region in (`))?.options.map(option => option.label)).toContain("android");
    expect(values.at(-1)?.target).toMatchObject({ namespaceId: newId, definitionId: newId });
  }
  expect(await at('namespace $ns metric "User latency" @3 {region in (')).toBeNull();
  expect((await at('namespace Production metric "User latency" @3 {region in (',
    { namespaces: [], definitions: [] }))?.options.map(option => option.label)).toContain("android");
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
    { prefix: metricPrefix, partial: "av", suffix: "g() by (region)", label: "avg()", expectedTail: " by (region)" },
    { prefix: metricPrefix, partial: "", suffix: "avg() by (region)", label: "sum()", expectedTail: " by (region)" },
    { prefix: `${metricPrefix}sum(), `, partial: "per", suffix: "centiles (0.5, 0.95) range", label: "percentiles(0.99)", expectedTail: " range" },
    { prefix: analysisPrefix, partial: "tre", suffix: "nd(A) slope every 5m", label: "trend(A) slope", expectedTail: " every 5m" },
    { prefix: analysisPrefix, partial: "", suffix: "trend(A) line every 5m", label: "trend(A) slope", expectedTail: " every 5m" },
    { prefix: analysisPrefix, partial: "tre", suffix: 'nd(A) time_to_threshold threshold - 1.25e+2 every 5m legend "slope"', label: "trend(A) slope", expectedTail: ' every 5m legend "slope"' },
  ];
  for (const { prefix, partial, suffix, label, expectedTail } of cases) {
    const source = prefix + partial + suffix;
    expect(parseBayouQL(source).ok).toBe(true);
    const suggestion = await at(source, prefix.length + partial.length);
    expect(suggestion?.options.map(option => option.label)).toContain(label);
    const next = source.slice(0, suggestion!.from) + label + source.slice(suggestion!.to);
    expect(next).toBe(prefix + label + expectedTail);
    expect(parseBayouQL(next).ok).toBe(true);
  }
  for (const [head, prefix, suffix] of [
    [metricPrefix, "av", "() by (region)"],
    [metricPrefix, "", "() by (region)"],
    [metricPrefix, "", "av() by (region)"],
    [metricPrefix.trimEnd(), "", "() by (region)"],
    [`${metricPrefix}sum(), `, "per", " (0.5, 0.95) range"],
    [analysisPrefix, "tre", "(A) slope every 5m"],
    [analysisPrefix, "", "tre(A) slope every 5m"],
    [analysisPrefix, "", "(A) line every 5m"],
    [analysisPrefix, "tre", '(A) time_to_threshold threshold - 1.25e+2 every 5m legend "slope"'],
  ]) {
    const source = head + prefix + suffix;
    expect(parseBayouQL(source).ok).toBe(false);
    expect(await at(source, head.length + prefix.length)).toBeNull();
  }
});

test("bayouQLCompletion suggests only valid aggregation kinds in metric and let selections", async () => {
  const { at } = completions();
  const metricHead = 'namespace Production metric "User latency" select ';
  const inputHead = 'namespace Production let A = metric "User latency" @3 select ';
  for (const [before, suffix, scalarOnly] of [
    [metricHead, "", false],
    [metricHead + "avg(), ", "sum()", false],
    [metricHead + "avg(), ", "", false],
    [inputHead, "", true],
    [inputHead, "avg() formula A", true],
  ] as const) {
    const source = before + suffix;
    const result = await at(source, before.length);
    expect(result?.options.every(option => option.type === "function")).toBe(true);
    expect(result?.options.some(option => option.label === "top_values(10)")).toBe(!scalarOnly);
    for (const option of result!.options) {
      const completed = source.slice(0, result!.from) + (option.apply ?? option.label) + source.slice(result!.to);
      expect(parseBayouQL(completed + (scalarOnly && !suffix ? " formula A" : "")).ok).toBe(true);
    }
  }
  expect(await at(metricHead + "avg(), $reg")).toBeNull();
  const value = 'namespace Production metric "User latency" {region in ($reg';
  expect((await at(value))?.options.map(option => option.label)).toEqual(["$region"]);
});

test("bayouQLCompletion does not replace grouping, ranking, or time clauses with functions", async () => {
  const { at } = completions();
  const head = 'namespace Production metric "User latency" select avg() ';
  for (const suffix of ['by (region)', 'top 3 by peak', 'bottom 2 by range range', 'every 5m', 'range', 'offset 7d', 'sampling off']) {
    for (const tail of ['', ' unfinished']) {
      const first = await at(head + suffix + tail, head.length);
      expect(first?.options.some(option => option.type === "function") ?? false).toBe(false);
    }
  }
});

test("bayouQLCompletion inserts a missing function without consuming grouping or ranking", async () => {
  const { at } = completions();
  for (const list of ["", "avg(), "]) {
    const head = `namespace Production metric "User latency" select ${list}`;
    for (const suffix of ["by (region) top 5 by range", "top 5 by range"]) {
      const source = head + suffix;
      const result = await at(source, head.length);
      const option = result?.options.find(({ label }) => label === "sum()");
      expect(option).toBeDefined();
      const completed = source.slice(0, result!.from) + (option!.apply ?? option!.label) + source.slice(result!.to);
      expect(completed).toBe(head + "sum() " + suffix);
      expect(parseBayouQL(completed).ok).toBe(true);
    }
  }
  const incomplete = 'namespace Production metric "User latency" select av';
  expect(await at(`${incomplete}( by (region)`, incomplete.length)).toBeNull();
});

test("bayouQLCompletion consumes analysis arguments before the real time mode and legend", async () => {
  const { at } = completions();
  const head = 'namespace Production let A = metric "User latency" @3 select count() let B = metric "User latency" @3 select count() analysis ';
  for (const [name, operation, suffix, suggestion, time] of [
    ["set", "(A, B) intersection identity range", "", "set(A, B) intersection", "series"],
    ["set", '(A, B) union identity legend', ' range legend "Real legend"', "set(A, B) intersection", "range"],
    ["set", '(A, B) difference identity "every"', ' every 5m legend "Window"', "set(A, B) intersection", "series"],
    ["set", '(A, B) jaccard identity $region', ' legend "Variable identity"', "set(A, B) intersection", "series"],
    ["set", '(A, B) jaccard identity ${region:join:,}', ' legend "Formatted identity"', "set(A, B) intersection", "series"],
    ["set", '(A, B) union identity ${__user.login}', ' range', "set(A, B) intersection", "range"],
    ["set", '(A, B) union identity [[__user.login]]', ' range', "set(A, B) intersection", "range"],
    ["slo", '(A, B) burn_rate objective +.9e+0', ' range legend "SLO"', "slo(A, B) compliance objective 0.99", "range"],
    ["correlation", '(A, B)', ' every 5m legend range', "correlation(A, B)", "series"],
  ] as const) {
    const source = head + name + operation + suffix;
    const result = await at(source, head.length + name.length);
    expect(result?.options.map(option => option.label)).toContain(suggestion);
    const completed = source.slice(0, result!.from) + suggestion + source.slice(result!.to);
    expect(completed).toBe(head + suggestion + suffix);
    expect(parseBayouQL(completed)).toMatchObject({ ok: true, value: { time: { value: time } } });
  }
  const source = head + 'set(A, B) intersection identity range unexpected legend "Still here"';
  expect(await at(source, head.length + "set".length)).toBeNull();
  expect(await at(`${head}trend(A) slope`, head.length + "trend".length)).toBeNull();
  const parsedButAmbiguous = head + 'set(A, B) union identity ${region:join:, {platform in (EU)} range';
  expect(parseBayouQL(parsedButAmbiguous).ok).toBe(true);
  expect(await at(parsedButAmbiguous, head.length + "set".length)).toBeNull();
  for (const identity of ['${reg range legend "${region}"', '${region:join:, range legend "text } inside"']) {
    expect(await at(`${head}set(A, B) union identity ${identity}`, head.length + "set".length)).toBeNull();
  }
});

test("bayouQLCompletion replaces a number next to a time keyword", async () => {
  const { at } = completions();
  const head = 'namespace Production let A = metric "User latency" @3 select count() ';
  const cases = [
    [head + 'let B = metric "User latency" @3 select count() analysis ', 'slo', '(A, B) burn_rate objective 0.9', 'range', 'slo(A, B) compliance objective 0.99'],
    [head + 'analysis ', 'trend', '(A) time_to_threshold threshold - 1.25e+2', 'every 5m', 'trend(A) slope'],
  ] as const;
  for (const [prefix, operation, argumentsText, suffix, label] of cases) {
    const source = prefix + operation + argumentsText + suffix;
    expect(parseBayouQL(source).ok).toBe(true);
    const result = await at(source, prefix.length + operation.length);
    expect(result?.options).toContainEqual(expect.objectContaining({ label, apply: `${label} ` }));
    expect(result?.to).toBe(prefix.length + operation.length + argumentsText.length);
    expect(parseBayouQL(prefix + label + " " + source.slice(result!.to)).ok).toBe(true);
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

test("draftTemplateContext still detects escaped variables when completion declines an ambiguous value boundary", async () => {
  const { at, datasource, values } = completions();
  const variables = { platform: ["desktop"] };
  const templating = new BayouTemplating(templateService(variables));
  datasource.applyTemplateVariables = target => templating.query(target);
  const before = 'namespace Production metric "User latency" {region in ("a';
  const source = `${before}), platform in ("\\u0024platform")} select avg()`;
  const parsed = parseBayouQL(source);
  expect(parsed.ok).toBe(false);
  const context = () => draftTemplateContext(parsed, datasource, source);
  const original = context();
  expect(await at(source, before.length)).toBeNull();
  variables.platform = ["console"];
  expect(context()).not.toBe(original);
  expect(await at(source, before.length)).toBeNull();
  expect(values).toEqual([]);
});

const codeMirrorEditorTest = "BayouQLEditor refreshes typed completion, rejects stale results, and keeps lint on identical picks";
test(codeMirrorEditorTest, async () => {
  const { BAYOUQL_CLIENT_TEST } = process.env;
  if (!BAYOUQL_CLIENT_TEST) {
    // The plugin suite uses react-server for shared web code. Run the actual
    // React/CodeMirror editor with the web workspace's client and DOM harness.
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path, "--test-name-pattern", codeMirrorEditorTest], {
      env: { ...process.env, BAYOUQL_CLIENT_TEST: "1" },
      stdout: "pipe", stderr: "pipe", timeout: 8000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return;
  }
  await import("../../web/test-preload.dom");
  const React = require("../../web/node_modules/react") as typeof import("react")["default"];
  // Grafana supplies this external in production; use the same React instance
  // as the web workspace's DOM renderer here.
  mock.module("react", () => ({ ...React, default: React }));
  const { render, fireEvent, waitFor, act } = await import("../../web/node_modules/@testing-library/react/pure");
  const { BayouQLEditor } = await import("../src/code-editor");
  const { EditorView } = await import("@codemirror/view");
  const { diagnosticCount, forEachDiagnostic } = await import("@codemirror/lint");
  const { acceptCompletion, completionStatus, currentCompletions, startCompletion } = await import("@codemirror/autocomplete");
  const { datasource } = harness();
  const props: Parameters<typeof BayouQLEditor>[0] = {
    target: { refId: "A", namespaceId: ns.id, definitionId: metric.definitionId, aggregations: [{ kind: "avg" as const }] },
    catalog: { namespaces: [ns], definitions: [metric] }, datasource,
    variables: [{ value: "$region" }, { value: "$replica" }, { value: "$rack" }], templateContext: "",
    onModeChange: () => {}, apply: () => undefined, builder: () => null,
  };
  const element = (range?: { from: Date; to: Date }) => React.createElement(BayouQLEditor, { ...props, range }) as Parameters<typeof render>[0];
  const screen = render(element());
  try {
    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    const view = EditorView.findFromDOM(screen.container.querySelector(".cm-editor")!)!;
    const setSource = (source: string, anchor = source.length) => act(() => view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: source }, selection: { anchor },
    }));
    const type = (insert: string) => act(() => {
      const from = view.state.selection.main.head;
      view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: "input.type" });
    });
    const labels = () => currentCompletions(view.state).map(item => item.label).sort();
    const prefix = 'namespace Production metric "User latency"';
    const invalid = `${prefix} select avg() by (missing)`;
    setSource(invalid, prefix.indexOf('"User') + 1);
    await waitFor(() => expect(diagnosticCount(view.state)).toBe(1));
    act(() => { startCompletion(view); });
    await waitFor(() => expect(labels()).toContain(metric.name));
    await act(async () => { await Bun.sleep(80); expect(acceptCompletion(view)).toBe(true); });
    expect(view.state.doc.toString()).toBe(invalid);
    expect(diagnosticCount(view.state)).toBe(1);
    expect(screen.getByRole("status").textContent).toContain('"missing" is not a grouping label');

    const analysis = 'namespace Production let A = metric "User latency" @3 select count() by (missing) analysis trend(A) slope';
    setSource(analysis, analysis.indexOf("trend") + "trend".length);
    await waitFor(() => expect(diagnosticCount(view.state)).toBe(1));
    act(() => { startCompletion(view); });
    await waitFor(() => expect(labels()).toContain("trend(A) slope"));
    await act(async () => { await Bun.sleep(80); expect(acceptCompletion(view)).toBe(true); });
    expect(view.state.doc.toString()).toBe(analysis);
    expect(diagnosticCount(view.state)).toBe(1);

    const beforeValue = `${prefix} {region in (`;
    setSource(`${beforeValue})} select avg()`, beforeValue.length);
    type("$r");
    await waitFor(() => expect(labels()).toEqual(["$rack", "$region", "$replica"]));
    type("e");
    await waitFor(() => expect(labels()).toEqual(["$region", "$replica"]));

    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<string[]>();
    datasource.getLabelValues = (_target, _label, _valueType, from?: Date) => {
      if (from?.getTime() === 100) return Promise.resolve(["current option"]);
      started.resolve();
      return pending.promise;
    };
    setSource(`${beforeValue})} select avg()`, beforeValue.length);
    act(() => { startCompletion(view); });
    await started.promise;
    screen.rerender(element({ from: new Date(100), to: new Date(200) }));
    expect(completionStatus(view.state)).toBeNull();
    fireEvent.keyDown(view.contentDOM, { key: " ", code: "Space", ctrlKey: true });
    await waitFor(() => expect(labels()).toContain("current option"));
    await act(async () => { pending.resolve(["stale option"]); await Bun.sleep(100); });
    expect(labels()).toContain("current option");
    expect(labels()).not.toContain("stale option");

    // A publication changes the metadata and lookup key without rewriting @current.
    const draftPrefix = 'namespace Production derived "Saved share" @current {current in (';
    const draftText = `${draftPrefix})}`;
    const range = { from: new Date(100), to: new Date(200) };
    const published: BayouDerivedDefinitionMetadata = { ...derived, currentVersion: 3, analysis: { timeMode: "series", notices: [] } };
    datasource.getLabelValues = async target => [target.version?.mode === "number" ? `version ${target.version.number}` : "unpinned"];
    setSource(draftText, draftPrefix.length);
    act(() => { startCompletion(view); });
    await waitFor(() => expect(labels()).toContain("version 2"));
    datasource.getQueryDefinitions = async () => [metric, published];
    props.catalog = { ...props.catalog, definitions: [metric, published] };
    screen.rerender(element(range));
    expect(completionStatus(view.state)).toBeNull();
    act(() => { startCompletion(view); });
    await waitFor(() => expect(labels()).toContain("version 3"));
    expect(view.state.doc.toString()).toBe(draftText);

    // After discovery recovers, lint reports the current draft without implying
    // the action succeeded, whether the draft is valid or has another error.
    const apply = mock(() => undefined);
    props.apply = apply;
    screen.rerender(element(range));
    for (const action of ["Apply & Run", "Format"]) {
      for (const [source, lintMessage] of [[`${prefix} select sum()`, ""], [invalid, '"missing" is not a grouping label']]) {
        setSource(source);
        let fail = true;
        datasource.getQueryDefinitions = async () => {
          if (fail) { fail = false; throw new Error("Temporary metadata failure"); }
          return [metric, published];
        };
        fireEvent.click(screen.getByRole("button", { name: action }));
        await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Could not load authorized definitions"));
        await waitFor(() => {
          expect(screen.getByRole("status").textContent).toContain(lintMessage || "BayouQL draft is valid.");
          const messages: string[] = [];
          forEachDiagnostic(view.state, diagnostic => messages.push(diagnostic.message));
          expect(messages).toEqual(lintMessage ? [expect.stringContaining(lintMessage)] : []);
        });
        expect(screen.getByText(/Unapplied changes/)).toBeTruthy();
        expect(view.state.doc.toString()).toBe(source);
        expect(apply).not.toHaveBeenCalled();
      }
    }
  } finally {
    screen.unmount();
  }
}, 10_000);
