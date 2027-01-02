import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { codeDraftTargetKey, EditorSession, labelDiscoveryKey, type EditorSessionHost } from "../src/session";
import { BayouTemplating } from "../src/templating";
import { templateService } from "./template-service";
import type { BayouDefinitionMetadata, BayouMetricDefinitionMetadata, BayouNamespaceSummary, BayouQuery } from "../src/types";

const defaultNamespace: BayouNamespaceSummary = { id: "aabbccdd-0000-0000-0000-000000000101", name: "default", isDefault: true };
const alternateNamespace: BayouNamespaceSummary = { id: "aabbccdd-0000-0000-0000-000000000102", name: "alternate", isDefault: false };

function metric(namespaceId: string, definitionId: string): BayouMetricDefinitionMetadata {
  return {
    kind: "metric",
    namespaceId,
    definitionId,
    name: definitionId,
    description: null,
    currentVersion: 1,
    versions: [{
      definitionId,
      sourceVersionId: `${definitionId}-version-1`,
      version: 1,
      valueType: "numeric",
      granularitySeconds: 60,
      labels: [],
    }],
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test("session keeps a committed namespace target while Grafana's prop is stale", async () => {
  const defaultMetric = metric(defaultNamespace.id, "default-definition");
  const alternateMetric = metric(alternateNamespace.id, "alternate-definition");
  const catalogs = new Map<string, BayouDefinitionMetadata[]>([
    [defaultNamespace.id, [defaultMetric]],
    [alternateNamespace.id, []],
  ]);
  const initialTarget = {
    refId: "A",
    datasource: { type: "bayoudb-datasource", uid: "bayoudb-demo" },
    namespaceId: defaultNamespace.id,
    definitionId: defaultMetric.definitionId,
    version: { mode: "current" as const },
    aggregations: [{ kind: "sum" as const }],
    filters: [],
  };
  const commits: BayouQuery[] = [];
  const host: EditorSessionHost = {
    datasource: {
      getNamespaces: async () => [defaultNamespace, alternateNamespace],
      getQueryDefinitions: async (namespaceId) => catalogs.get(namespaceId) ?? [],
      getLabelValues: async () => [],
    },
    // This deliberately remains the initial object until the test simulates a
    // new React prop delivery below.
    query: () => initialTarget,
    range: () => ({ from: new Date(0), to: new Date(1) }),
    commit: (next) => { commits.push(next); },
    changed: () => {},
  };
  const session = new EditorSession(host);

  await session.start();
  // A local edit may not yet have reached Grafana when the namespace changes.
  session.patchTarget({ filters: [{ label: "region", op: "in", values: ["us"] }] });
  session.selectNamespace(alternateNamespace.id);
  await settle();
  expect(commits.at(-1)).toMatchObject({
    refId: "A",
    datasource: initialTarget.datasource,
    namespaceId: alternateNamespace.id,
  });

  // Grafana commonly materializes a fresh object for the stale target. Its
  // identity differs, but it must not overwrite the namespace change.
  session.synchronizeQuery({
    aggregations: [{ groupBy: [], kind: "sum" }],
    sourceKind: "metric",
    timeMode: "series",
    definitionId: defaultMetric.definitionId,
    namespaceId: defaultNamespace.id,
    refId: "A",
  });
  expect(session.query()).toMatchObject({
    refId: "A",
    datasource: initialTarget.datasource,
    namespaceId: alternateNamespace.id,
  });
  session.synchronizeQuery(initialTarget);
  session.selectNamespace(defaultNamespace.id);
  await settle();
  expect(commits.at(-1)).toMatchObject({
    namespaceId: defaultNamespace.id,
    definitionId: defaultMetric.definitionId,
  });

  catalogs.set(alternateNamespace.id, [alternateMetric]);
  session.selectNamespace(alternateNamespace.id);
  await settle();
  expect(commits.at(-1)).toMatchObject({
    namespaceId: alternateNamespace.id,
    definitionId: alternateMetric.definitionId,
  });
  // A catalog may finish before Grafana acknowledges the namespace commit. The
  // stale default target must not replace the selected metric it just seeded.
  session.synchronizeQuery({
    filters: [],
    aggregations: [{ kind: "sum" }],
    version: { mode: "current" },
    definitionId: defaultMetric.definitionId,
    namespaceId: defaultNamespace.id,
    refId: "A",
  });
  expect(session.query()).toMatchObject({
    namespaceId: alternateNamespace.id,
    definitionId: alternateMetric.definitionId,
  });
});

test("session drops a catalog response from the namespace it left behind", async () => {
  const defaultMetric = metric(defaultNamespace.id, "default-definition");
  let resolveAlternate: ((definitions: BayouDefinitionMetadata[]) => void) | undefined;
  const alternateCatalog = new Promise<BayouDefinitionMetadata[]>((resolve) => { resolveAlternate = resolve; });
  const commits: BayouQuery[] = [];
  let propTarget: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "saved" };
  const session = new EditorSession({
    datasource: {
      getNamespaces: async () => [defaultNamespace, alternateNamespace],
      getQueryDefinitions: async (namespaceId) => namespaceId === alternateNamespace.id
        ? alternateCatalog
        : [defaultMetric],
      getLabelValues: async () => [],
    },
    query: () => propTarget,
    range: () => ({ from: new Date(0), to: new Date(1) }),
    commit: (next) => { commits.push(next); },
    changed: () => {},
  });
  await session.start();

  session.selectNamespace(alternateNamespace.id);
  session.selectNamespace(defaultNamespace.id);
  await settle();
  expect(commits.at(-1)).toMatchObject({
    namespaceId: defaultNamespace.id,
    definitionId: defaultMetric.definitionId,
  });

  resolveAlternate?.([metric(alternateNamespace.id, "late-alternate-definition")]);
  await settle();
  expect(session.query()).toMatchObject({
    namespaceId: defaultNamespace.id,
    definitionId: defaultMetric.definitionId,
  });
  expect(commits.at(-1)).toMatchObject({
    namespaceId: defaultNamespace.id,
    definitionId: defaultMetric.definitionId,
  });

  // Simulating Grafana's delivery of the committed prop updates the observed
  // identity but cannot resurrect the response already discarded above.
  propTarget = commits.at(-1)!;
  session.synchronizeQuery(propTarget);
  expect(session.query()).toBe(propTarget);
});

test("an earlier echo of a repeated namespace selection cannot acknowledge the latest selection", async () => {
  const thirdNamespace = { id: "aabbccdd-0000-0000-0000-000000000103", name: "third", isDefault: false };
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric" };
  const finalCatalog = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const definition = metric(alternateNamespace.id, "new-metric");
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  let alternateRequests = 0;
  const session = new EditorSession({
    datasource: {
      getNamespaces: async () => [defaultNamespace, alternateNamespace, thirdNamespace],
      getQueryDefinitions: async id => id === alternateNamespace.id && ++alternateRequests === 2 ? finalCatalog.promise : [],
      getLabelValues: async () => [],
    }, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {},
    commit: (next, run) => commits.push({ next, run }),
  });
  await session.start();
  session.selectNamespace(alternateNamespace.id);
  session.selectNamespace(thirdNamespace.id);
  session.selectNamespace(alternateNamespace.id);
  const [first, intermediate, latest] = commits.map(({ next }) => next);
  expect(first).toEqual(latest);
  expect(first).not.toBe(latest);
  for (const stale of [
    { ...first!, hide: false },
    { ...target },
    { ...first!, filters: [], timeMode: "series" as const },
    { ...intermediate!, hide: false },
  ]) {
    session.synchronizeQuery(stale);
    expect(session.query()).toBe(latest);
  }
  const acknowledgement = { ...latest!, hide: false };
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);
  finalCatalog.resolve([definition]);
  await settle();
  expect(session.snapshot().definitions).toEqual([definition]);
  expect(commits).toHaveLength(4);
  expect(commits.at(-1)).toMatchObject({ next: { namespaceId: alternateNamespace.id, definitionId: definition.definitionId }, run: true });
});

test("a same-refId host replacement supersedes a pending namespace transition and its catalog", async () => {
  const replacementNamespace = { id: "namespace-replacement", name: "replacement", isDefault: false };
  const namespaces = [defaultNamespace, alternateNamespace, replacementNamespace];
  const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const replacementMetric = metric(replacementNamespace.id, "replacement-definition");
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric" };
  const replacement: BayouQuery = { ...target, namespaceId: replacementNamespace.id, definitionId: replacementMetric.definitionId };
  const datasource = { getNamespaces: async () => namespaces, getLabelValues: async () => [],
    getQueryDefinitions: (id: string) => id === alternateNamespace.id ? pending.promise : Promise.resolve(id === replacementNamespace.id ? [replacementMetric] : []) };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: next => commits.push(next) });
  await session.start();
  session.selectNamespace(alternateNamespace.id);
  const origin = session.query();
  session.synchronizeQuery(replacement);
  expect(session.query()).toBe(replacement);
  expect(session.applyCodeTarget(origin, { namespaceId: alternateNamespace.id, namespaces, definitions: [] }, codeDraftTargetKey(origin), datasource)).toBeUndefined();
  pending.resolve([metric(alternateNamespace.id, "abandoned-metric")]);
  await settle();
  expect(session.snapshot().definitions).toEqual([]);
  expect(commits).toEqual([origin]);
  session.refreshScope();
  await settle();
  expect(session.snapshot().definitions).toEqual([replacementMetric]);
  expect(commits).toEqual([origin]);
});

test.each(["definition", "filter"] as const)("a changed %s in the departed namespace replaces the pending namespace target", async (change) => {
  const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const original = metric(defaultNamespace.id, "original-metric");
  const other = metric(defaultNamespace.id, "replacement-metric");
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: original.definitionId,
    filters: [{ label: "region", op: "in", values: ["us"] }] };
  const replacement: BayouQuery = change === "definition" ? { ...target, definitionId: other.definitionId }
    : { ...target, filters: [{ label: "region", op: "in", values: ["eu"] }] };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getLabelValues: async () => [],
      getQueryDefinitions: async id => id === alternateNamespace.id ? pending.promise : [original, other] },
    query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {}, commit: next => commits.push(next),
  });
  await session.start();
  session.selectNamespace(alternateNamespace.id);
  session.synchronizeQuery(replacement);
  expect(session.query()).toBe(replacement);
  pending.resolve([metric(alternateNamespace.id, "abandoned-metric")]);
  await settle();
  expect(session.snapshot().definitions).toEqual([]);
  session.refreshScope();
  await settle();
  expect(session.snapshot().definitions).toEqual([original, other]);
  expect(session.query()).toBe(replacement);
  expect(commits).toHaveLength(1);
});

test("a normalized namespace acknowledgement keeps the pending catalog eligible to seed", async () => {
  const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const definition = metric(alternateNamespace.id, "new-metric");
  const target = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric", datasource: { uid: "bayou" } };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getLabelValues: async () => [],
      getQueryDefinitions: async id => id === alternateNamespace.id ? pending.promise : [] },
    query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {}, commit: next => commits.push(next),
  });
  await session.start();
  session.selectNamespace(alternateNamespace.id);
  const acknowledgement: BayouQuery = { refId: "A", namespaceId: alternateNamespace.id, filters: [] };
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);
  pending.resolve([definition]);
  await settle();
  expect(session.snapshot().definitions).toEqual([definition]);
  expect(session.query().definitionId).toBe(definition.definitionId);
  expect(commits).toHaveLength(2);
});

test("chart equations survive discovery and clear all metric pins on a namespace change", async () => {
  let query: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "inline_equation", catalogSourceKind: "derived_metric", equation: {
    expression: "A * 100", inputs: [{ slot: 0, definitionId: "original", version: 1, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] }],
  } };
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getQueryDefinitions: async (namespace) => [metric(namespace, "other")], getLabelValues: async () => [] },
    query: () => query, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {}, commit: (next) => { query = next; },
  });
  await session.start();
  expect(query.equation!.inputs[0]!.definitionId).toBe("original");
  session.selectNamespace(alternateNamespace.id);
  await settle();
  expect(query.sourceKind).toBe("inline_equation");
  expect(query.catalogSourceKind).toBeUndefined();
  expect(query.equation).toEqual({ expression: "A * 100", name: undefined, inputs: [{ slot: 0, aggregation: { kind: "sum" }, filters: [], groupBy: [] }] });
  expect(query.definitionId).toBeUndefined();
});

test("equation value discovery pins each input and ignores stale source/range responses", async () => {
  const a = metric(defaultNamespace.id, "errors");
  const b = metric(defaultNamespace.id, "total");
  if (a.kind !== "metric" || b.kind !== "metric") throw new Error("Expected metrics");
  a.currentVersion = 2;
  a.versions[0]!.granularitySeconds = 30;
  a.versions.push({ ...a.versions[0]!, version: 2, sourceVersionId: "errors-v2", granularitySeconds: 60 });
  b.versions[0]!.valueType = "string";
  const requests: Array<{ args: Parameters<EditorSessionHost["datasource"]["getLabelValues"]>; resolve(values: string[]): void }> = [];
  let range = { from: new Date(0), to: new Date(60_000) };
  const initial: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "inline_equation", equation: {
    expression: "A / B", inputs: [
      { slot: 0, definitionId: a.definitionId, version: 1, aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "region", op: "in", values: ["saved"] }] },
      { slot: 1, definitionId: b.definitionId, version: 1, aggregation: { kind: "approx_distinct" }, groupBy: [], filters: [{ label: "region", op: "in", values: [] }] },
    ],
  } };
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [a, b],
      getLabelValues: (...args) => new Promise((resolve) => requests.push({ args, resolve })) },
    query: () => initial, range: () => range, commit: () => {}, changed: () => {},
  });
  await session.start();
  session.refreshLabelValues(); // Saved filters require no focus/click.
  session.refreshLabelValues(); // Re-renders deduplicate requests in flight.
  expect(requests).toHaveLength(2);
  expect(requests[0]!.args).toEqual([
    { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "metric", definitionId: a.definitionId,
      version: { mode: "number", number: 1 }, filters: initial.equation!.inputs[0]!.filters },
    "region", "numeric", range.from, range.to,
  ]);
  expect(requests[1]!.args.slice(1, 3)).toEqual(["region", "string"]);
  requests[0]!.resolve(["errors-only"]);
  requests[1]!.resolve(["total-only"]);
  await settle();
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(initial, "region", 0))).toEqual(["errors-only"]);
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(initial, "region", 1))).toEqual(["total-only"]);
  session.refreshLabelValues();
  expect(requests).toHaveLength(2);

  range = { from: new Date(60_000), to: new Date(120_000) };
  session.refreshLabelValues();
  expect(requests).toHaveLength(4);
  expect(session.snapshot().labelValues.size).toBe(0);
  session.patchTarget({ equation: { ...initial.equation!, inputs: initial.equation!.inputs.map((input) => input.slot === 0 ? { ...input, version: 2 } : input) } }, false);
  session.refreshLabelValues();
  expect(requests).toHaveLength(6);
  requests[2]!.resolve(["stale range/version"]);
  requests[3]!.resolve(["stale total"]);
  await settle();
  expect(session.snapshot().labelValues.size).toBe(0);
  expect(session.snapshot().loadingLabels.size).toBe(2);
  expect(requests[4]!.args[0].version).toEqual({ mode: "number", number: 2 });
  expect(requests[4]!.args.slice(2)).toEqual(["numeric", range.from, range.to]);
  requests[4]!.resolve(["current errors"]);
  requests[5]!.resolve([]);
  await settle();
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(session.query(), "region", 0))).toEqual(["current errors"]);
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(session.query(), "region", 1))).toEqual([]);
});

test("derived discovery invalidates in-flight results when selected metadata changes without a chart edit", async () => {
  const definition: BayouDefinitionMetadata = { kind: "derived_metric", namespaceId: defaultNamespace.id, definitionId: "derived",
    name: "derived", description: null, currentVersion: 2, status: "current", minimumGranularitySeconds: 60,
    dimensions: [{ id: "region", name: "region" }], outputUnit: null, formulaSummary: "A", dependencyIssues: [] };
  const query: BayouQuery = { refId: "A", namespaceId: definition.namespaceId, definitionId: definition.definitionId,
    sourceKind: "derived_metric", version: { mode: "current" }, filters: [{ label: "region", op: "in", values: [] }] };
  const requests: Array<{ args: Parameters<EditorSessionHost["datasource"]["getLabelValues"]>; resolve(values: string[]): void }> = [];
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition],
      getLabelValues: (...args) => new Promise(resolve => requests.push({ args, resolve })) },
    query: () => query, range: () => ({ from: new Date(0), to: new Date(60_000) }), commit: () => {}, changed: () => {},
  });
  await session.start();
  const range = { version: 2, timeMode: "range" } as const;
  const series = { version: 2, timeMode: "series" } as const;
  const latest = { ...series, version: 3 };
  const key = (metadata: typeof range | typeof series | typeof latest) => labelDiscoveryKey(query, "region", undefined, metadata);
  session.refreshLabelValues(range);
  session.refreshLabelValues(series);
  session.refreshLabelValues(latest);
  session.refreshLabelValues(latest);
  expect(requests.map(({ args: [{ version, discoveryTimeMode }] }) => [version, discoveryTimeMode])).toEqual([
    [{ mode: "number", number: 2 }, "range"], [{ mode: "number", number: 2 }, "series"], [{ mode: "number", number: 3 }, "series"],
  ]);
  expect(session.query()).toBe(query);
  expect(query.version).toEqual({ mode: "current" });
  requests[2]!.resolve(["latest"]);
  requests[0]!.resolve(["stale range"]);
  requests[1]!.resolve(["stale series"]);
  await settle();
  expect([...session.snapshot().labelValues]).toEqual([[key(latest), ["latest"]]]);
  expect(key(latest)).not.toBe(key(series));
  expect(key(series)).not.toBe(key(range));
});

test("metric label discovery pins the metadata version without changing the chart selector", async () => {
  const earliest = metric(defaultNamespace.id, "errors");
  const first = { ...earliest.versions[0]!, labels: [{ name: "region", path: "region" }] };
  const second = { ...first, version: 2, valueType: "string" as const };
  let definition = { ...earliest, versions: [first] };
  const query: BayouQuery = { refId: "A", namespaceId: definition.namespaceId, definitionId: definition.definitionId,
    version: { mode: "current" }, filters: [{ label: "region", op: "in", values: [] }] };
  const versions: Array<[BayouQuery["version"], string]> = [];
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition],
      getLabelValues: async (target, _label, type) => { versions.push([target.version, type]); return [type]; } },
    query: () => query, range: () => ({ from: new Date(0), to: new Date(60_000) }), commit: () => {}, changed: () => {},
  });
  await session.start();
  const context = session.labelDiscoveryContext();
  session.refreshLabelValues();
  await settle();
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(query, "region", undefined, { version: 1 }))).toEqual(["numeric"]);
  session.synchronizeQuery({ ...query, version: { mode: "all" } });
  session.refreshLabelValues();
  await settle();
  session.synchronizeQuery(query);

  definition = { ...definition, currentVersion: 2, versions: [first, second] };
  session.retryDefinitions();
  await settle();
  expect(session.labelDiscoveryContext()).not.toBe(context);
  session.refreshLabelValues();
  await settle();
  expect([...session.snapshot().labelValues]).toEqual([[labelDiscoveryKey(query, "region", undefined, { version: 2 }), ["string"]]]);
  expect(session.query()).toBe(query);
  expect(query.version).toEqual({ mode: "current" });

  session.patchTarget({ version: { mode: "number", number: 1 } });
  session.refreshLabelValues();
  await settle();
  expect(versions).toEqual([
    [{ mode: "number", number: 1 }, "numeric"], [{ mode: "all" }, "numeric"],
    [{ mode: "number", number: 2 }, "string"], [{ mode: "number", number: 1 }, "numeric"],
  ]);
});

test("discovery retries failures explicitly and updates when another filter narrows the input", async () => {
  let calls = 0;
  const initial: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "errors", filters: [{ label: "region", op: "in", values: [] }] };
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [metric(defaultNamespace.id, "errors")],
      getLabelValues: async () => { if (++calls === 1) throw new Error("Discovery unavailable"); return ["us"]; } },
    query: () => initial, range: () => ({ from: new Date(0), to: new Date(60_000) }), commit: () => {}, changed: () => {},
  });
  await session.start();
  session.refreshLabelValues();
  await settle();
  const key = labelDiscoveryKey(initial, "region", undefined, { version: 1 });
  expect(session.snapshot().labelErrors.get(key)).toBe("Discovery unavailable");
  session.refreshLabelValues();
  expect(calls).toBe(1); // Do not loop on a failed request.
  session.loadLabelValues("region");
  await settle();
  expect(calls).toBe(2);
  expect(session.snapshot().labelErrors.size).toBe(0);
  expect(session.snapshot().labelValues.get(key)).toEqual(["us"]);
  session.patchTarget({ filters: [{ label: "region", op: "in", values: ["us"] }] });
  session.refreshLabelValues();
  expect(calls).toBe(2); // Its own selection cannot hide other suggestions.
  session.patchTarget({ filters: [...session.query().filters!, { label: "platform", op: "in", values: ["web"] }] });
  session.refreshLabelValues();
  await settle();
  expect(calls).toBe(4);
  expect(session.snapshot().labelValues.has(key)).toBe(false);
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(session.query(), "region", undefined, { version: 1 }))).toEqual(["us"]);
});

test("templated namespaces and definitions survive discovery and unavailable selections", async () => {
  let namespace = defaultNamespace.id;
  const query: BayouQuery = { refId: "A", namespaceId: "$namespace", definitionId: "$metric", aggregations: [{ kind: "sum" }], filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const commits: BayouQuery[] = [];
  const requested: string[] = [];
  const session = new EditorSession({
    datasource: {
      resolveTemplate: (value) => value === "$namespace" ? namespace : value === "$metric" ? "metric" : value,
      getNamespaces: async () => [defaultNamespace, alternateNamespace],
      getQueryDefinitions: async (id) => { requested.push(id); return [metric(id, "metric")]; },
      getLabelValues: async () => [],
    }, query: () => query, range: () => ({ from: new Date(0), to: new Date(1) }), commit: (target) => commits.push(target), changed: () => {},
  });
  await session.start();
  namespace = alternateNamespace.id;
  await session.refreshScope();
  namespace = "unavailable";
  await session.refreshScope();
  expect(session.snapshot().definitions).toEqual([]);
  expect(commits).toEqual([]);
  expect(session.query()).toBe(query);
  expect(requested).toEqual([defaultNamespace.id, alternateNamespace.id]);
});

test("changing a parent variable invalidates label suggestions even when saved target text is unchanged", async () => {
  let region = "us";
  let requests = 0;
  const definition = metric(defaultNamespace.id, "metric");
  if (definition.kind !== "metric") throw new Error("Expected metric");
  definition.versions[0]!.labels = [{ name: "region", path: "region" }, { name: "host", path: "host" }];
  const query: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "metric", filters: [
    { label: "region", op: "in", values: ["$region"] }, { label: "host", op: "in", values: [] },
  ] };
  const session = new EditorSession({
    datasource: {
      getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition],
      getLabelValues: async () => { requests++; return [region]; },
      applyTemplateVariables: (target) => ({ ...target, filters: target.filters?.map((filter) => ({ ...filter, values: filter.values.map((value) => value === "$region" ? region : value) })) }),
    }, query: () => query, range: () => ({ from: new Date(0), to: new Date(1) }), commit: () => {}, changed: () => {},
  });
  await session.start();
  session.refreshLabelValues(); await settle();
  expect(requests).toBe(2);
  region = "eu";
  session.refreshLabelValues(); await settle();
  expect(requests).toBe(4);
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(query, "host", undefined, { version: 1 }))).toEqual(["eu"]);
});

test("label discovery invalidates on resolved predicates and offsets despite unresolved chart grouping", async () => {
  const definition = metric(defaultNamespace.id, "metric");
  const variables = { region: ["us"], offset: "1h", label: "host" };
  const templating = new BayouTemplating(templateService(variables));
  const query: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: definition.definitionId,
    offsetSeconds: "$offset", aggregations: [{ kind: "sum", groupBy: ["$unresolved"] }],
    filters: [{ label: "region", op: "in", values: ["$region"] }, { label: "$label", op: "in", values: [] }] };
  const requests: Array<{ label: string; offset?: number | string; filters?: BayouQuery["filters"] }> = [];
  const session = new EditorSession({
    datasource: {
      getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition],
      resolveTemplate: value => templating.scalar(value), applyTemplateVariables: target => templating.query(target),
      getLabelValues: async (target, label) => {
        const resolvedLabel = templating.scalar(label);
        const { offsetSeconds, filters } = templating.query({ ...target, aggregations: undefined, timeMode: "range",
          filters: target.filters?.filter(filter => templating.scalar(filter.label) !== resolvedLabel) });
        requests.push({ label: resolvedLabel, offset: offsetSeconds, filters });
        return filters?.flatMap(filter => filter.values) ?? [];
      },
    }, query: () => query, range: () => ({ from: new Date(0), to: new Date(60_000) }), commit: () => {}, changed: () => {},
  });
  expect(() => templating.query(query)).toThrow("$unresolved");
  await session.start();
  session.refreshLabelValues(); await settle();
  const hostKey = labelDiscoveryKey(query, "$label", undefined, { version: 1 });
  expect(session.snapshot().labelValues.get(hostKey)).toEqual(["us"]);
  variables.region = ["eu", "apac"];
  session.refreshLabelValues(); await settle();
  expect(session.snapshot().labelValues.get(hostKey)).toEqual(["eu", "apac"]);
  variables.offset = "2h";
  session.refreshLabelValues(); await settle();
  expect(requests.filter(({ label }) => label === "host")).toEqual([
    { label: "host", offset: 3600, filters: [{ label: "region", op: "in", values: ["us"] }] },
    { label: "host", offset: 3600, filters: [{ label: "region", op: "in", values: ["eu", "apac"] }] },
    { label: "host", offset: 7200, filters: [{ label: "region", op: "in", values: ["eu", "apac"] }] },
  ]);
});

test("an unavailable variable selection invalidates catalog requests already in flight", async () => {
  let namespace = defaultNamespace.id;
  const query: BayouQuery = { refId: "A", namespaceId: "$namespace", definitionId: "$metric" };
  const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const session = new EditorSession({
    datasource: { resolveTemplate: () => namespace, getNamespaces: async () => [defaultNamespace],
      getQueryDefinitions: () => pending.promise, getLabelValues: async () => [] },
    query: () => query, range: () => ({ from: new Date(0), to: new Date(1) }), commit: () => {}, changed: () => {},
  });
  const initial = session.start();
  await settle();
  namespace = "unavailable";
  await session.start();
  pending.resolve([metric(defaultNamespace.id, "stale")]);
  await initial;
  expect(session.snapshot().definitions).toEqual([]);
  expect(session.query()).toEqual(query);
});

test("equation discovery adds target and input offsets and invalidates historical suggestions", async () => {
  const definition = metric(defaultNamespace.id, "ccu");
  let query: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "inline_equation", offsetSeconds: "1h", equation: {
    expression: "A", inputs: [{ slot: 0, definitionId: "ccu", version: 1, aggregation: { kind: "sum" }, groupBy: [], offsetSeconds: "1d",
      filters: [{ label: "region", op: "in", values: [] }] }],
  } };
  const offsets: Array<number | string | undefined> = [];
  const session = new EditorSession({
    datasource: { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition],
      getLabelValues: async (target) => { offsets.push(target.offsetSeconds); return [String(target.offsetSeconds)]; } },
    query: () => query, range: () => ({ from: new Date("2026-01-02"), to: new Date("2026-01-03") }), commit: () => {}, changed: () => {},
  });
  await session.start();
  session.refreshLabelValues(); await settle();
  expect(offsets).toEqual([90000]);
  const previousKey = labelDiscoveryKey(query, "region", 0);
  query = { ...query, equation: { ...query.equation!, inputs: query.equation!.inputs.map((input) => ({ ...input, offsetSeconds: "1w" })) } };
  session.synchronizeQuery(query);
  session.refreshLabelValues(); await settle();
  expect(offsets).toEqual([90000, 608400]);
  expect(session.snapshot().labelValues.has(previousKey)).toBe(false);
  expect(session.snapshot().labelValues.get(labelDiscoveryKey(query, "region", 0))).toEqual(["608400"]);
  const invalid = { ...query, offsetSeconds: "invalid" };
  session.synchronizeQuery(invalid);
  query = invalid;
  session.refreshLabelValues(); await settle();
  expect(offsets).toHaveLength(2);
  expect(session.snapshot().labelErrors.get(labelDiscoveryKey(query, "region", 0))).toContain("Time offset");
});

test("catalog seeding on namespace changes preserves panel identity and independent options", () =>
  hegel.testAsync(async tc => {
    const [refId, uid] = tc.draw(gs.tuples(gs.text({ minSize: 1, maxSize: 8 }), gs.text({ minSize: 1, maxSize: 24 })));
    const panel = { refId, datasource: { type: "bayoudb-datasource", uid }, hide: tc.draw(gs.booleans()),
      sampling: tc.draw(gs.sampledFrom(["auto", "off"] as const)),
      timeMode: tc.draw(gs.sampledFrom(["series", "range"] as const)), offsetSeconds: tc.draw(gs.integers({ minValue: 0, maxValue: 86_400 })) };
    const { offsetSeconds, ...identity } = panel;
    const seed = tc.draw(gs.sampledFrom(["numeric", "string", "derived_metric"] as const));
    const base = metric(alternateNamespace.id, "new-metric");
    const next: BayouDefinitionMetadata = seed === "derived_metric" ? {
      kind: "derived_metric", namespaceId: alternateNamespace.id, definitionId: base.definitionId,
      name: "Derived", description: null, currentVersion: 1, status: "current", minimumGranularitySeconds: 60,
      dimensions: [], outputUnit: null, formulaSummary: "A", dependencyIssues: [],
    } : { ...base, versions: base.versions.map(version => ({ ...version, valueType: seed })) };
    const ranking = { direction: "top", limit: 10, by: "peak" } as const;
    const saved: BayouQuery = { ...panel, namespaceId: defaultNamespace.id, definitionId: "old-metric", version: { mode: "all" }, ranking,
      aggregations: [{ kind: "max" }], bucketSeconds: 120, groupBy: ["old"], filters: [{ label: "old", op: "in", values: ["value"] }] };
    const commits: Array<{ target: BayouQuery; run: boolean }> = [];
    const session = new EditorSession({ query: () => saved, range: () => ({ from: new Date(0), to: new Date(1) }),
      datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getQueryDefinitions: async () => [next], getLabelValues: async () => [] },
      commit: (target, run) => commits.push({ target, run }), changed: () => {} });
    await session.start();
    session.selectNamespace(alternateNamespace.id);
    await settle();
    expect(commits).toEqual([
      { target: { ...panel, namespaceId: alternateNamespace.id, ranking }, run: true },
      { target: { ...identity, ...(offsetSeconds % 60 === 0 ? { offsetSeconds } : {}),
        namespaceId: alternateNamespace.id, definitionId: next.definitionId, sourceKind: next.kind, version: { mode: "current" },
        filters: [], ...(seed === "derived_metric" ? {} : { aggregations: [{ kind: seed === "numeric" ? "sum" : "approx_distinct" }] }) }, run: true },
    ]);
  }));

test("applyCodeTarget commits once, ignores a same-namespace stale prop, and retains inactive Builder and Grafana fields", async () => {
  const definition = metric(defaultNamespace.id, "base-metric");
  const analysis: BayouQuery["analysis"] = { operation: { kind: "trend", output: "slope" }, inputs: [] };
  const target = { refId: "C", hide: true, datasource: { uid: "my-bayou" }, namespaceId: defaultNamespace.id,
    definitionId: "old-metric", aggregations: [{ kind: "sum" as const }], filters: [], bucketSeconds: 60, analysis };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const datasource = { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition], getLabelValues: async () => [] };
  const session = new EditorSession({
    datasource,
    query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {},
    commit: (next, run) => { commits.push({ next, run }); },
  });
  const catalog = { namespaceId: defaultNamespace.id, namespaces: [defaultNamespace], definitions: [definition] };
  session.applyCodeTarget({ refId: "ignored", hide: false, namespaceId: defaultNamespace.id, sourceKind: "inline_equation", equation: {
    expression: "A * $factor", inputs: [{ slot: 0, definitionId: definition.definitionId, version: 1, aggregation: { kind: "avg" }, filters: [], groupBy: [] }],
  } }, catalog, codeDraftTargetKey(target), datasource);
  session.synchronizeQuery({ ...target });
  expect(commits).toHaveLength(1);
  expect(commits[0]!.run).toBe(true);
  expect(session.query()).toMatchObject({ ...target, sourceKind: "inline_equation", catalogSourceKind: "metric",
    equation: { expression: "A * $factor" } });
  session.synchronizeQuery({ ...session.query(), equation: { inputs: session.query().equation!.inputs, expression: "A * $factor" } });
  session.applyCodeTarget({ refId: "ignored", namespaceId: defaultNamespace.id, sourceKind: "metric", definitionId: definition.definitionId, aggregations: [{ kind: "count" }] }, catalog, codeDraftTargetKey(session.query()), datasource);
  expect(session.query().bucketSeconds).toBeUndefined();
  expect(session.query().catalogSourceKind).toBeUndefined();
  expect(session.query().analysis).toEqual(analysis);
  expect(session.query().equation?.expression).toBe("A * $factor");
  expect(commits.map(({ run }) => run)).toEqual([true, true]);
});

test("applyCodeTarget retains a saved equation kind across Code chart edits and keys it as authored state", () => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "derived_metric",
    definitionId: "$source", version: { mode: "number", number: 3 }, groupBy: ["region"] };
  const namespaces = [defaultNamespace];
  const datasource = { getNamespaces: async () => namespaces, getQueryDefinitions: async () => [], getLabelValues: async () => [] };
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: () => {} });
  const catalog = { namespaceId: defaultNamespace.id, namespaces, definitions: [] };
  const analysis: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "analysis",
    analysis: { operation: { kind: "trend", output: "line" }, inputs: [] } };
  const applied = session.applyCodeTarget(analysis, catalog, codeDraftTargetKey(target), datasource)!;
  expect(applied).toMatchObject({ ...target, ...analysis, catalogSourceKind: "derived_metric" });
  const formula: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "inline_equation", equation: { expression: "A", inputs: [] } };
  const chart = session.applyCodeTarget(formula, catalog, codeDraftTargetKey(applied), datasource)!;
  expect(chart).toMatchObject({ ...target, ...formula, catalogSourceKind: "derived_metric" });
  session.synchronizeQuery(chart);
  session.synchronizeQuery({ ...chart, catalogSourceKind: "metric" });
  expect(session.applyCodeTarget(formula, catalog, codeDraftTargetKey(chart), datasource)).toBeUndefined();
});

test("applyCodeTarget invalidates previous discovery, publishes its own catalog and refreshes a template without reseeding", async () => {
  let resolveCatalog!: (definitions: BayouDefinitionMetadata[]) => void;
  const slowCatalog = new Promise<BayouDefinitionMetadata[]>((resolve) => { resolveCatalog = resolve; });
  let selection = alternateNamespace.id;
  const definition = metric(alternateNamespace.id, "code-metric");
  const target = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric" };
  const commits: BayouQuery[] = [];
  const catalogRequests: string[] = [];
  const namespaces = [defaultNamespace, alternateNamespace];
  const datasource = { getNamespaces: async () => namespaces, resolveTemplate: (value: string) => value === "$ns" ? selection : value,
    getQueryDefinitions: (id: string) => { catalogRequests.push(id); return catalogRequests.length === 1 ? slowCatalog : Promise.resolve([metric(id, "new-selection")]); },
    getLabelValues: async () => [] };
  const session = new EditorSession({
    datasource,
    query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {}, commit: (next) => { commits.push(next); },
  });
  const started = session.start();
  await settle();
  session.applyCodeTarget({ refId: "A", namespaceId: "$ns", definitionId: "$metric", aggregations: [{ kind: "count" }] },
    { namespaceId: alternateNamespace.id, namespaces, definitions: [definition] }, codeDraftTargetKey(target), datasource);
  resolveCatalog([metric(defaultNamespace.id, "stale")]);
  await started;
  session.refreshScope();
  expect(catalogRequests).toEqual([defaultNamespace.id]);
  expect(session.snapshot().definitions).toEqual([definition]);
  selection = defaultNamespace.id;
  session.refreshScope();
  await settle();
  expect(session.snapshot().definitions.map(({ definitionId }) => definitionId)).toEqual(["new-selection"]);
  expect(commits).toHaveLength(1);
  expect(session.query()).toMatchObject({ namespaceId: "$ns", definitionId: "$metric" });
});


test("applyCodeTarget accepts a same-refId host replacement rather than treating it as a stale echo", () => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
  const datasource = { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [], getLabelValues: async () => [] };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: next => commits.push(next) });
  const catalog = { namespaceId: defaultNamespace.id, namespaces: [defaultNamespace], definitions: [] };
  const authored = { ...target, aggregations: [{ kind: "avg" as const }] };
  const origin = codeDraftTargetKey(target);
  expect(session.applyCodeTarget(authored, catalog, origin, datasource)).toEqual(authored);
  session.synchronizeQuery({ ...target });
  expect(session.query()).toEqual(authored);
  const replacement = { ...target, aggregations: [{ kind: "last" as const }] };
  session.synchronizeQuery(replacement);
  expect(session.query()).toEqual(replacement);
  expect(session.applyCodeTarget(authored, catalog, origin, datasource)).toBeUndefined();
  expect(session.applyCodeTarget(authored, catalog, codeDraftTargetKey(replacement), { ...datasource })).toBeUndefined();
  expect(commits).toEqual([authored]);
});

test("a normalized Code acknowledgement retains draft ownership and the next apply preserves Grafana fields", () => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
  const datasource = { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [], getLabelValues: async () => [] };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: next => commits.push(next) });
  const catalog = { namespaceId: defaultNamespace.id, namespaces: [defaultNamespace], definitions: [] };
  const applied = session.applyCodeTarget({ ...target, aggregations: [{ kind: "avg" }] }, catalog, codeDraftTargetKey(target), datasource)!;
  // A second draft starts from the local commit before Grafana adds defaults.
  const draftOrigin = codeDraftTargetKey(applied);
  const acknowledgement = { ...applied, hide: false, sourceKind: "metric" as const, datasource: { uid: "bayou" },
    timeMode: "series" as const, version: { mode: "current" as const }, aggregations: [{ kind: "avg" as const, groupBy: [] }] };
  session.synchronizeQuery(acknowledgement);
  expect(codeDraftTargetKey(session.query())).toBe(draftOrigin);
  const next = session.applyCodeTarget({ ...applied, aggregations: [{ kind: "last" }] }, catalog, draftOrigin, datasource);
  expect(next).toMatchObject({ refId: "A", hide: false, datasource: acknowledgement.datasource, aggregations: [{ kind: "last" }] });
  expect(commits).toHaveLength(2);
});

test("a run without authored changes accepts Grafana's normalized target for the next edit", () => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "inline_equation",
    equation: { expression: "A * 2", inputs: [{ slot: 0, definitionId: "first", version: 1, aggregation: { kind: "sum" }, groupBy: [], filters: [] }] } };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [], getQueryDefinitions: async () => [], getLabelValues: async () => [] },
    changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  session.patchTarget({}, true);
  expect(commits).toEqual([{ next: target, run: true }]);
  const acknowledgement = { ...target, hide: false, timeMode: "series" as const, datasource: { uid: "bayou" } };
  expect(codeDraftTargetKey(acknowledgement)).toBe(codeDraftTargetKey(target));
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);
  session.patchTarget({ offsetSeconds: 60 }, false);
  expect(commits[1]).toEqual({ next: { ...acknowledgement, offsetSeconds: 60 }, run: false });
});

test("the first Builder edit after acknowledgement ignores stale props until the next target is acknowledged", () => {
  let prop: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
  const datasource = { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [], getLabelValues: async () => [] };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({ datasource, query: () => prop, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: next => commits.push(next) });
  session.patchTarget({ aggregations: [{ kind: "avg" }] });
  prop = { ...commits[0]!, hide: false };
  session.synchronizeQuery(prop);
  expect(session.query()).toBe(prop);
  session.patchTarget({ bucketSeconds: 120 });
  session.synchronizeQuery({ ...prop });
  session.patchTarget({ offsetSeconds: 3600 });
  session.synchronizeQuery(commits[1]!);
  expect(session.query()).toMatchObject({ bucketSeconds: 120, offsetSeconds: 3600 });
  expect(commits[2]).toMatchObject({ bucketSeconds: 120, offsetSeconds: 3600 });
  const replacement = { ...prop, definitionId: "replacement" };
  session.synchronizeQuery(replacement);
  expect(session.query()).toBe(replacement);
});

test("superseded Code and Builder echoes do not replace the latest local target before acknowledgement", () => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
  const datasource = { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [], getLabelValues: async () => [] };
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: () => {} });
  const catalog = { namespaceId: defaultNamespace.id, namespaces: [defaultNamespace], definitions: [] };
  const code = session.applyCodeTarget({ ...target, aggregations: [{ kind: "avg" }] }, catalog, codeDraftTargetKey(target), datasource)!;
  session.patchTarget({ bucketSeconds: 120 });
  const builder = session.query();
  session.synchronizeQuery({ ...code });
  expect(session.query()).toBe(builder);
  session.patchTarget({ offsetSeconds: 3600 });
  const latest = session.query();
  session.synchronizeQuery({ ...target });
  session.synchronizeQuery({ ...builder });
  expect(session.query()).toEqual({ ...code, bucketSeconds: 120, offsetSeconds: 3600 });
  const acknowledgement = { ...latest };
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);
  session.synchronizeQuery(target);
  expect(session.query()).toBe(target);
});

test.each(["base key", "earlier commit key"] as const)("EditorSession recognizes an exact latest target with a repeated %s despite a skipped delivery", repeatedKey => {
  const base: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id };
  const session = new EditorSession({ query: () => base, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [], getQueryDefinitions: async () => [], getLabelValues: async () => [] },
    changed: () => {}, commit: () => {} });
  const bucketSeconds = repeatedKey === "base key" ? undefined : 60;
  if (bucketSeconds !== undefined) session.patchTarget({ bucketSeconds });
  const first = session.query();
  session.patchTarget({ bucketSeconds: 180 });
  const skipped = session.query();
  session.patchTarget({ bucketSeconds });
  const latest = session.query();
  session.synchronizeQuery(first);
  expect(session.query()).toBe(latest);
  session.synchronizeQuery(latest);
  const replacement = { ...skipped, hide: false };
  session.synchronizeQuery(replacement);
  expect(session.query()).toBe(replacement);
});

test("EditorSession distinguishes known stale objects from a normalized round-trip acknowledgement", () => {
  const base: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id };
  const session = new EditorSession({ query: () => base, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [], getQueryDefinitions: async () => [], getLabelValues: async () => [] },
    changed: () => {}, commit: () => {} });
  session.patchTarget({ bucketSeconds: 60 });
  const first = session.query();
  session.patchTarget({ bucketSeconds: 120 });
  const second = session.query();
  session.patchTarget({ bucketSeconds: 60 });
  const latest = session.query();
  session.synchronizeQuery(second);
  session.synchronizeQuery(first);
  expect(session.query()).toBe(latest);
  const acknowledgement = { ...latest, hide: false };
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);

  session.patchTarget({ bucketSeconds: 180 });
  const intermediate = session.query();
  session.patchTarget({ bucketSeconds: 60 });
  const returned = session.query();
  const staleCopy = { ...acknowledgement };
  session.synchronizeQuery(staleCopy);
  session.synchronizeQuery(intermediate);
  for (const stale of [acknowledgement, staleCopy]) {
    session.synchronizeQuery(stale);
    expect(session.query()).toBe(returned);
  }
  const finalAcknowledgement = { ...returned, hide: false };
  session.synchronizeQuery(finalAcknowledgement);
  expect(session.query()).toBe(finalAcknowledgement);
});

test("EditorSession acknowledges a normalized round trip after observing the intervening edit", () => {
  const base: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({ query: () => base, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [], getQueryDefinitions: async () => [], getLabelValues: async () => [] },
    changed: () => {}, commit: next => commits.push(next) });
  session.patchTarget({ aggregations: [{ kind: "avg" }] });
  session.patchTarget({ aggregations: base.aggregations });
  const roundTrip = session.query();
  for (const stale of [base, { ...base, hide: false }, { ...base, filters: [] }]) {
    session.synchronizeQuery(stale);
    expect(session.query()).toBe(roundTrip);
  }
  session.synchronizeQuery({ ...commits[0]!, hide: false });
  expect(session.query()).toBe(roundTrip);
  const acknowledgement = { ...roundTrip, hide: false };
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);
  const replacement = { ...commits[0]!, datasource: { uid: "replacement" } };
  session.synchronizeQuery(replacement);
  expect(session.query()).toBe(replacement);
  session.patchTarget({ bucketSeconds: 60 });
  expect(commits.at(-1)).toEqual({ ...replacement, bucketSeconds: 60 });
});

test("EditorSession acknowledges adjacent commits with the same authored fields as one target", () => {
  const base: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id };
  const session = new EditorSession({ query: () => base, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [], getQueryDefinitions: async () => [], getLabelValues: async () => [] },
    changed: () => {}, commit: () => {} });
  session.patchTarget({ bucketSeconds: 60 });
  session.patchTarget({ hide: false });
  const acknowledgement = { ...session.query(), filters: [] };
  session.synchronizeQuery(acknowledgement);
  expect(session.query()).toBe(acknowledgement);
  session.synchronizeQuery(base);
  expect(session.query()).toBe(base);
});

test("EditorSession keeps a pending edit through reordered prop deliveries and releases it to the host", () =>
  hegel.test(tc => {
    const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
    const commits: BayouQuery[] = [];
    const catalog = { namespaceId: defaultNamespace.id, namespaces: [defaultNamespace], definitions: [] };
    let datasource = { getNamespaces: async () => catalog.namespaces, getQueryDefinitions: async () => catalog.definitions,
      getLabelValues: async () => [] };
    const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
      get datasource() { return datasource; }, changed: () => {}, commit: next => commits.push(next) });
    const rounds = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }), "edit bursts");
    const normalize = (query: BayouQuery): BayouQuery => ({
      ...query, hide: false, sourceKind: "metric", timeMode: "series", version: { mode: "current" },
      aggregations: query.aggregations?.map(aggregation => ({ ...aggregation, groupBy: [] })),
    });

    for (let round = 0; round < rounds; round++) {
      const base = session.query();
      const kind = base.aggregations?.[0]?.kind === "max" ? "min" : "max";
      const aggregations: NonNullable<BayouQuery["aggregations"]> = [{ kind }];
      if (tc.draw(gs.booleans(), "start in Code")) {
        expect(session.applyCodeTarget({ ...base, aggregations }, catalog, codeDraftTargetKey(base), datasource)).toBeDefined();
      } else session.patchTarget({ aggregations });
      const edited = session.query();
      session.patchTarget({ aggregations: base.aggregations });
      const roundTrip = session.query();
      expect(codeDraftTargetKey(roundTrip)).toBe(codeDraftTargetKey(base));
      // Before Grafana reports the intermediate edit, the base fields are
      // still stale. After that progress they can acknowledge the round trip.
      for (const stale of [base, edited]) {
        session.synchronizeQuery(tc.draw(gs.booleans()) ? stale : normalize(stale));
        expect(session.query()).toBe(roundTrip);
      }

      const bucketSeconds = 60 * (round + 1);
      session.patchTarget({ bucketSeconds });
      const latest = session.query();
      expect(latest).toEqual({ ...base, bucketSeconds });
      const staleProps = tc.draw(gs.permutations([base, edited, roundTrip, edited]), "reordered or repeated props");
      const deliveries = tc.draw(gs.integers({ minValue: 0, maxValue: staleProps.length }), "delivered props");
      for (const stale of staleProps.slice(0, deliveries)) {
        session.synchronizeQuery(tc.draw(gs.booleans()) ? stale : normalize(stale));
        expect(session.query()).toBe(latest);
      }

      const outcome = tc.draw(gs.sampledFrom(["exact", "normalized", "replacement", "datasource"] as const), "settlement");
      if (outcome === "datasource") datasource = { ...datasource };
      const delivered = outcome === "exact" ? latest : outcome === "normalized" ? normalize(latest)
        : outcome === "datasource" ? base : { ...base, definitionId: `external-${round}` };
      session.synchronizeQuery(delivered);
      expect(session.query()).toBe(delivered);
      // Once the host owns the target again, the abandoned edit history cannot
      // veto a fresh prop with the same fields as an earlier local edit.
      const returned = normalize(edited);
      session.synchronizeQuery(returned);
      expect(session.query()).toBe(returned);
      expect(commits).toHaveLength((round + 1) * 3);
    }
  }));

test("EditorSession seeds only the owned catalog across reordered namespace deliveries", () =>
  hegel.testAsync(async tc => {
    const namespace = defaultNamespace.id;
    const departed = alternateNamespace.id;
    const target: BayouQuery = { refId: "A", namespaceId: namespace, definitionId: "saved" };
    const oldCatalog = Promise.withResolvers<BayouDefinitionMetadata[]>();
    const currentCatalog = Promise.withResolvers<BayouDefinitionMetadata[]>();
    const startedOldCatalog = Promise.withResolvers<void>();
    const definition = metric(namespace, "first");
    const commits: Array<{ next: BayouQuery; run: boolean }> = [];
    const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
      datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getQueryDefinitions: id => {
        if (id !== departed) return currentCatalog.promise;
        startedOldCatalog.resolve();
        return oldCatalog.promise;
      }, getLabelValues: async () => [] },
      changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
    // Leave the initial catalog unresolved, but make the namespace list available.
    const started = session.start();
    await settle();
    session.selectNamespace(departed);
    const intermediate = session.query();
    await startedOldCatalog.promise;
    session.selectNamespace(namespace);
    const cleared = session.query();
    expect(cleared).toEqual({ refId: "A", namespaceId: namespace });
    const finishOld = () => oldCatalog.resolve([metric(departed, "stale")]);
    const before = tc.draw(gs.permutations(["base", "intermediate", "old catalog"] as const), "delivery order");
    const deliveries = before.slice(0, tc.draw(gs.integers({ minValue: 0, maxValue: before.length }), "events before acknowledgement"));
    for (const event of deliveries) {
      if (event === "old catalog") finishOld();
      else {
        const stale = event === "base" ? target : intermediate;
        session.synchronizeQuery(tc.draw(gs.booleans()) ? stale : { ...stale, hide: false, filters: [] });
      }
      await settle();
      expect(session.query()).toBe(cleared);
      expect(session.snapshot().definitions).toEqual([]);
      expect(commits).toHaveLength(2);
    }

    const acknowledged = tc.draw(gs.booleans()) ? cleared : { ...cleared, hide: false, filters: [] };
    session.synchronizeQuery(acknowledged);
    expect(session.query()).toBe(acknowledged);
    const ownership = tc.draw(gs.sampledFrom(["keep", "Code", "replacement"] as const), "catalog ownership");
    const replacement: BayouQuery = { ...acknowledged, filters: [{ label: "region", op: "in", values: [] }] };
    if (ownership === "Code") session.setCatalogDiscoveryMode("metadata-only");
    if (ownership === "replacement") session.synchronizeQuery(replacement);
    currentCatalog.resolve([definition]);
    await started;
    await settle();
    if (!deliveries.includes("old catalog")) {
      finishOld();
      await settle();
    }
    expect(session.snapshot().definitions).toEqual([definition]);
    if (ownership === "keep") {
      expect(commits).toHaveLength(3);
      expect(commits[2]).toMatchObject({ next: { namespaceId: namespace, definitionId: definition.definitionId }, run: true });
    } else {
      expect(commits).toHaveLength(2);
      expect(session.query()).toBe(ownership === "replacement" ? replacement : acknowledged);
    }
  }));

test("retryDefinitions rediscovers a literal replacement namespace without seeding its draft", async () => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric" };
  const replacement: BayouQuery = { refId: "A", namespaceId: alternateNamespace.id, filters: [{ label: "region", op: "in", values: ["eu"] }] };
  const definition = metric(alternateNamespace.id, "new-metric");
  const requests: string[] = [];
  const commits: BayouQuery[] = [];
  let discoveries = 0;
  const session = new EditorSession({
    datasource: {
      getNamespaces: async () => {
        if (++discoveries === 1) return [defaultNamespace];
        if (discoveries === 2) throw new Error("Namespace discovery unavailable");
        return [defaultNamespace, alternateNamespace];
      },
      getQueryDefinitions: async id => { requests.push(id); return id === alternateNamespace.id ? [definition] : []; },
      getLabelValues: async () => [],
    }, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {}, commit: next => commits.push(next),
  });
  await session.start();
  session.synchronizeQuery(replacement);
  session.refreshScope();
  await settle();
  expect(session.snapshot().definitionsError).toBe("Namespace discovery unavailable");
  expect(requests).toEqual([defaultNamespace.id]);
  session.retryDefinitions();
  await settle();
  expect(discoveries).toBe(3);
  expect(requests).toEqual([defaultNamespace.id, alternateNamespace.id]);
  expect(session.snapshot()).toMatchObject({ namespaces: [defaultNamespace, alternateNamespace], definitions: [definition], definitionsError: null });
  expect(session.query()).toBe(replacement);
  expect(commits).toEqual([]);
});

test.each(["initial load", "retry"])("a variable change during namespace discovery preserves the draft on %s", async (path) => {
  const pending = Promise.withResolvers<BayouNamespaceSummary[]>();
  let scope = defaultNamespace.id;
  const target: BayouQuery = { refId: "A", namespaceId: "$ns", filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const definition = metric(alternateNamespace.id, "new-metric");
  const requests: string[] = [];
  const commits: BayouQuery[] = [];
  const session = new EditorSession({
    datasource: {
      resolveTemplate: value => value === "$ns" ? scope : value,
      getNamespaces: () => pending.promise,
      getQueryDefinitions: async id => {
        requests.push(id);
        if (path === "retry" && requests.length === 1) throw new Error("Catalog unavailable");
        return [definition];
      },
      getLabelValues: async () => [],
    }, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), changed: () => {}, commit: next => commits.push(next),
  });
  const started = session.start();
  scope = alternateNamespace.id;
  session.refreshScope();
  pending.resolve([defaultNamespace, alternateNamespace]);
  await started;
  expect(requests).toEqual([alternateNamespace.id]);
  if (path === "retry") {
    expect(session.snapshot().definitionsError).toBe("Catalog unavailable");
    session.retryDefinitions();
    await settle();
    expect(requests).toEqual([alternateNamespace.id, alternateNamespace.id]);
  }
  expect(session.snapshot()).toMatchObject({ definitions: [definition], definitionsError: null });
  expect(session.query()).toBe(target);
  expect(commits).toEqual([]);
});

test("refreshScope discovers newly readable namespaces without seeding or accepting older discoveries", async () => {
  const latestNamespace = { id: "namespace-latest", name: "latest", isDefault: false };
  const older = Promise.withResolvers<BayouNamespaceSummary[]>();
  let scope = defaultNamespace.id;
  let discoveries = 0;
  const catalogRequests: string[] = [];
  const commits: BayouQuery[] = [];
  const target: BayouQuery = { refId: "A", namespaceId: "$ns", filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const session = new EditorSession({
    datasource: {
      resolveTemplate: value => value === "$ns" ? scope : value,
      getNamespaces: () => {
        ++discoveries;
        if (discoveries === 1) return Promise.resolve([defaultNamespace]);
        if (discoveries === 2) return older.promise;
        return Promise.resolve([defaultNamespace, latestNamespace]);
      },
      getQueryDefinitions: async id => { catalogRequests.push(id); return id === defaultNamespace.id ? [] : [metric(id, `${id}-metric`)]; },
      getLabelValues: async () => [],
    }, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }), commit: next => commits.push(next), changed: () => {},
  });
  await session.start();
  scope = alternateNamespace.id;
  session.refreshScope();
  expect(session.snapshot().definitionsLoading).toBe(true);
  scope = latestNamespace.id;
  session.refreshScope();
  await settle();
  older.resolve([defaultNamespace, alternateNamespace]);
  await settle();
  expect(session.snapshot().namespaces).toEqual([defaultNamespace, latestNamespace]);
  expect(session.snapshot().definitions).toEqual([metric(latestNamespace.id, `${latestNamespace.id}-metric`)]);
  expect(catalogRequests).toEqual([defaultNamespace.id, latestNamespace.id]);
  expect(session.query()).toEqual(target);
  expect(commits).toEqual([]);
});

test.each([
  ["unresolved variable", undefined],
  ["multiple values", ["a", "b"] as string[]],
  ["invalid UUID", "not-a-uuid"],
  ["unreadable namespace", "aabbccdd-0000-0000-0000-000000000003"],
] as const)("selectNamespace rejects %s without altering the current target or catalog", async (_reason, selection) => {
  const namespace = { ...defaultNamespace, id: "aabbccdd-0000-0000-0000-000000000001" };
  const definition = metric(namespace.id, "selected");
  const target: BayouQuery = { refId: "A", namespaceId: namespace.id, definitionId: definition.definitionId,
    version: { mode: "number", number: 1 }, aggregations: [{ kind: "avg" }], filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const variables: Record<string, string | string[]> = selection === undefined ? {} : { ns: selection };
  const templating = new BayouTemplating(templateService(variables));
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const requests: string[] = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { resolveTemplate: value => templating.scalar(value), getNamespaces: async () => [namespace],
      getQueryDefinitions: async id => { requests.push(id); return [definition]; }, getLabelValues: async () => [] },
    changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  expect(session.selectNamespace("$ns")).toBe(false);
  expect(session.snapshot().namespaceSelectionError).toContain("$ns must resolve to one readable namespace UUID");
  expect(session.snapshot().definitions).toEqual([definition]);
  expect(session.query()).toBe(target);
  expect(commits).toEqual([]);

  variables.ns = namespace.id.toUpperCase();
  await session.refreshScope();
  expect(commits).toEqual([]); // Variable resolution does not apply the rejected choice.
  expect(session.selectNamespace("$ns")).toBe(true);
  expect(session.snapshot().namespaceSelectionError).toBeNull();
  expect(commits).toEqual([{ next: { ...target, namespaceId: "$ns" }, run: false }]);
  expect(requests).toEqual([namespace.id]);
});

test("selectNamespace preserves authored sources and does not run on a different readable namespace variable", async () => {
  const namespace = { ...alternateNamespace, id: "aabbccdd-0000-0000-0000-000000000002" };
  const definitions = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "$metric",
    version: { mode: "number", number: 1 }, aggregations: [{ kind: "avg" }], filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { resolveTemplate: value => value === "$ns" ? namespace.id : value,
      getNamespaces: async () => [defaultNamespace, namespace], getQueryDefinitions: id => id === namespace.id ? definitions.promise : Promise.resolve([]),
      getLabelValues: async () => [] }, changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  expect(session.selectNamespace("$ns")).toBe(true);
  expect(session.snapshot().definitionsLoading).toBe(true);
  const definition = metric(namespace.id, "different");
  definitions.resolve([definition]);
  await settle();
  expect(session.snapshot().definitions).toEqual([definition]);
  expect(commits).toEqual([{ next: { ...target, namespaceId: "$ns" }, run: false }]);
});

test.each(["$ns", "AABBCCDD-0000-0000-0000-000000000000"])("selectNamespace preserves the query when %s resolves to the same readable namespace", async authored => {
  const id = "aabbccdd-0000-0000-0000-000000000000";
  const first = metric(id, "first-metric");
  const selected = metric(id, "selected-metric");
  const target: BayouQuery = { refId: "A", namespaceId: authored, definitionId: selected.definitionId,
    version: { mode: "number", number: 1 }, aggregations: [{ kind: "avg", groupBy: ["region"] }], bucketSeconds: 120,
    filters: [{ label: "region", op: "in", values: ["eu"] }], equation: { expression: "A * 2", inputs: [] },
    analysis: { operation: { kind: "trend", output: "line" }, inputs: [] } };
  let discoveries = 0;
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { resolveTemplate: value => value === "$ns" ? id : value,
      getNamespaces: async () => [{ ...defaultNamespace, id }], getQueryDefinitions: async () => { ++discoveries; return [first, selected]; },
      getLabelValues: async () => [] }, changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  session.selectNamespace(id);
  await session.refreshScope();
  expect(commits).toEqual([{ next: { ...target, namespaceId: id }, run: false }]);
  expect(discoveries).toBe(1);
  expect(session.snapshot().definitions).toEqual([first, selected]);
});

test.each(["failed discovery", "newly readable namespace", "changed variable"])("selectNamespace preserves a draft with an equivalent UUID after %s", async scenario => {
  const namespace = { ...alternateNamespace, id: "aabbccdd-0000-0000-0000-000000000000" };
  const first = metric(namespace.id, "first-metric");
  const selected = metric(namespace.id, "selected-metric");
  const target: BayouQuery = { refId: "A", namespaceId: "$ns", definitionId: selected.definitionId,
    version: { mode: "number", number: 1 }, filters: [{ label: "region", op: "in", values: ["eu"] }],
    equation: { expression: "A * 2", inputs: [] }, analysis: { operation: { kind: "trend", output: "line" }, inputs: [] } };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const catalogRequests: string[] = [];
  let namespaceRequests = 0;
  let scope = scenario === "changed variable" ? defaultNamespace.id : namespace.id.toUpperCase();
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: {
      resolveTemplate: value => value === "$ns" ? scope : value,
      getNamespaces: async () => {
        if (++namespaceRequests > 1) return [defaultNamespace, namespace];
        if (scenario === "failed discovery") throw new Error("Discovery unavailable");
        return [defaultNamespace];
      },
      getQueryDefinitions: async id => { catalogRequests.push(id); return id === namespace.id ? [first, selected] : []; },
      getLabelValues: async () => [],
    }, changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  expect(session.snapshot().namespaces).not.toContain(namespace);
  scope = namespace.id.toUpperCase();
  expect(session.selectNamespace(namespace.id)).toBe(false);
  await settle();
  expect(commits).toEqual([]);
  expect(session.selectNamespace(namespace.id)).toBe(true);
  await settle();
  expect(namespaceRequests).toBe(2);
  expect(catalogRequests.at(-1)).toBe(namespace.id);
  expect(session.snapshot()).toMatchObject({ definitions: [first, selected], namespacesError: null, definitionsError: null });
  expect(commits).toEqual([{ next: { ...target, namespaceId: namespace.id }, run: false }]);
  expect(session.query()).toEqual({ ...target, namespaceId: namespace.id });
});

test.each([true, false])("selectNamespace transfers only owned seed permission after failed namespace discovery (owned: %s)", async owned => {
  const namespace = { ...alternateNamespace, id: "aabbccdd-0000-0000-0000-000000000000" };
  const definition = metric(namespace.id, "new-metric");
  const target: BayouQuery = { refId: "A", namespaceId: "$ns" };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const catalogRequests: string[] = [];
  let namespaceRequests = 0;
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: {
      resolveTemplate: value => value === "$ns" ? namespace.id.toUpperCase() : value,
      getNamespaces: async () => {
        if (++namespaceRequests === 1) throw new Error("Discovery unavailable");
        return [namespace];
      },
      getQueryDefinitions: async id => { catalogRequests.push(id); return [definition]; },
      getLabelValues: async () => [],
    }, changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  expect(session.snapshot().namespacesError).toBe("Discovery unavailable");
  if (!owned) {
    session.setCatalogDiscoveryMode("metadata-only");
    session.setCatalogDiscoveryMode("builder");
  }
  expect(session.selectNamespace(namespace.id)).toBe(false);
  await settle();
  expect(commits).toEqual([]);
  expect(session.selectNamespace(namespace.id)).toBe(true);
  await settle();
  const equivalent = { ...target, namespaceId: namespace.id };
  expect(namespaceRequests).toBe(2);
  expect(catalogRequests).toEqual([namespace.id]);
  expect(session.snapshot()).toMatchObject({ definitions: [definition], namespacesError: null, definitionsError: null });
  expect(commits[0]).toEqual({ next: equivalent, run: false });
  if (owned) {
    expect(commits).toHaveLength(2);
    expect(commits[1]).toMatchObject({ next: { ...equivalent, definitionId: definition.definitionId }, run: true });
  } else {
    expect(commits).toHaveLength(1);
    expect(session.query()).toEqual(equivalent);
  }
});

test.each(["malformed UUID", "incomplete template", "unreadable", "failed refresh", "newly readable", "superseded by edit"] as const)(
  "selectNamespace preserves the draft and runs for a %s literal choice until confirmed and selected again", async scenario => {
    const definition = metric(defaultNamespace.id, "old-metric");
    const nextDefinition = metric(alternateNamespace.id, "new-metric");
    const pending = Promise.withResolvers<BayouNamespaceSummary[]>();
    const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: definition.definitionId,
      version: { mode: "number", number: 1 }, aggregations: [{ kind: "avg", groupBy: ["region"] }], bucketSeconds: 120,
      filters: [{ label: "region", op: "in", values: ["eu"] }], equation: { expression: "A * 2", inputs: [] },
      analysis: { operation: { kind: "trend", output: "line" }, inputs: [] } };
    const commits: Array<{ next: BayouQuery; run: boolean }> = [];
    let namespaceRequests = 0;
    const catalogRequests: string[] = [];
    const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
      datasource: { getNamespaces: () => ++namespaceRequests === 1 ? Promise.resolve([defaultNamespace]) : pending.promise,
        getQueryDefinitions: async id => { catalogRequests.push(id); return [id === defaultNamespace.id ? definition : nextDefinition]; },
        getLabelValues: async () => [] }, changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
    await session.start();
    const choice = scenario === "malformed UUID" ? "aabbccdd-0000-0000-0000-00000000010"
      : scenario === "incomplete template" ? "${ns" : alternateNamespace.id.toUpperCase();
    expect(session.selectNamespace(choice)).toBe(false);
    expect(session.query()).toBe(target);
    expect(commits).toEqual([]);
    expect(session.snapshot()).toMatchObject({ definitions: [definition], definitionsLoading: false });
    if (scenario === "malformed UUID" || scenario === "incomplete template") {
      expect(namespaceRequests).toBe(1);
      expect(session.snapshot().namespaceSelectionError).toContain("valid namespace UUID");
      return;
    }
    expect(namespaceRequests).toBe(2);
    expect(session.snapshot().namespaceSelectionError).toContain("readable list");
    const edited = { ...target, bucketSeconds: 180 };
    if (scenario === "superseded by edit") session.synchronizeQuery(edited);
    if (scenario === "failed refresh") pending.reject(new Error("Discovery unavailable"));
    else pending.resolve(scenario === "unreadable" ? [defaultNamespace] : [defaultNamespace, alternateNamespace]);
    await settle();
    expect(session.query()).toBe(scenario === "superseded by edit" ? edited : target);
    expect(commits).toEqual([]);
    expect(catalogRequests).toEqual([defaultNamespace.id]);
    expect(session.snapshot()).toMatchObject({ definitions: [definition], namespacesError: null,
      namespaces: scenario === "newly readable" ? [defaultNamespace, alternateNamespace] : [defaultNamespace] });
    if (scenario !== "newly readable") return;

    expect(session.selectNamespace(choice)).toBe(true);
    await settle();
    expect(catalogRequests).toEqual([defaultNamespace.id, alternateNamespace.id]);
    expect(session.snapshot()).toMatchObject({ definitions: [nextDefinition], definitionsLoading: false, namespaceSelectionError: null });
    expect(commits).toEqual([
      { next: { refId: "A", namespaceId: choice }, run: true },
      { next: { refId: "A", namespaceId: choice, definitionId: nextDefinition.definitionId, sourceKind: "metric",
        version: { mode: "current" }, aggregations: [{ kind: "sum" }], filters: [] }, run: true },
    ]);
  });

test.each([
  ["range", "disabled", true],
  ["series", "unavailable", false],
] as const)("seeding a %s-only saved analysis honors its required options and %s dependency", async (timeMode, issue, run) => {
  const definition: BayouDefinitionMetadata = {
    kind: "derived_metric", namespaceId: alternateNamespace.id, definitionId: "saved-analysis", name: "saved analysis", description: null,
    currentVersion: 1, status: "needs_review", minimumGranularitySeconds: 60, dimensions: [], outputUnit: null, formulaSummary: "A",
    analysis: { timeMode, notices: [] }, dependencyIssues: [{ slot: 0, alias: "A", issue }],
  };
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric",
    timeMode: timeMode === "range" ? "series" : "range", sampling: "auto", bucketSeconds: 120,
    ranking: { direction: "top", by: "peak", limit: 10 } };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getQueryDefinitions: async () => [definition],
      getLabelValues: async () => [] }, changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  session.selectNamespace(alternateNamespace.id);
  await settle();
  expect(commits).toHaveLength(2);
  expect(commits[1]).toStrictEqual({ run, next: { refId: "A", namespaceId: alternateNamespace.id, definitionId: definition.definitionId,
    sourceKind: "derived_metric", timeMode, sampling: "off", filters: [], version: { mode: "current" } } });
  expect(session.snapshot().definitions).toEqual([definition]);
});

test.each(["namespaces", "definitions", "acknowledged selection"] as const)("a host replacement during %s revokes seeding but keeps catalog discovery", async stage => {
  const namespaces = Promise.withResolvers<BayouNamespaceSummary[]>();
  const definitions = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const definition = metric(alternateNamespace.id, "new-metric");
  const target: BayouQuery = stage === "acknowledged selection" ? { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric" }
    : stage === "definitions" ? { refId: "A", namespaceId: alternateNamespace.id } : { refId: "A" };
  const replacement: BayouQuery = { refId: "A", namespaceId: alternateNamespace.id,
    ...(stage === "definitions" ? { hide: true } : { filters: [{ label: "region", op: "in", values: ["eu"] }] }) };
  const commits: BayouQuery[] = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: () => namespaces.promise, getQueryDefinitions: id => id === alternateNamespace.id ? definitions.promise : Promise.resolve([]),
      getLabelValues: async () => [] }, changed: () => {}, commit: next => commits.push(next) });
  const started = session.start();
  if (stage === "namespaces") session.synchronizeQuery(replacement);
  namespaces.resolve([defaultNamespace, alternateNamespace]);
  await settle();
  if (stage === "acknowledged selection") {
    await started;
    session.selectNamespace(alternateNamespace.id);
    session.synchronizeQuery({ ...commits[0]!, hide: false });
  }
  expect(session.snapshot().definitionsLoading).toBe(true);
  if (stage !== "namespaces") session.synchronizeQuery(replacement);
  definitions.resolve([definition]);
  await started;
  await settle();
  expect(session.snapshot().definitions).toEqual([definition]);
  expect(session.query()).toBe(replacement);
  session.retryDefinitions();
  await settle();
  expect(session.query()).toBe(replacement);
  expect(commits).toHaveLength(stage === "acknowledged selection" ? 1 : 0);
});

test.each(["Builder", "Code", "return to Builder"] as const)("unavailable namespace discovery preserves the saved source in %s", async mode => {
  const pending = Promise.withResolvers<BayouNamespaceSummary[]>();
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "saved",
    version: { mode: "number", number: 1 }, aggregations: [{ kind: "avg" }] };
  const definition = metric(alternateNamespace.id, "readable");
  const datasource = { getNamespaces: () => pending.promise, getQueryDefinitions: async () => [definition], getLabelValues: async () => [] };
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  const started = session.start();
  if (mode !== "Builder") session.setCatalogDiscoveryMode("metadata-only");
  if (mode === "return to Builder") session.setCatalogDiscoveryMode("builder");
  pending.resolve([alternateNamespace]);
  await started;
  expect(session.snapshot()).toMatchObject({ namespaces: [alternateNamespace], namespacesLoading: false, definitions: [] });
  expect(session.query()).toBe(target);
  expect(commits).toEqual([]);
  if (mode === "Code") {
    session.setCatalogDiscoveryMode("builder");
    await session.refreshScope();
    expect(session.query()).toBe(target);
    expect(commits).toEqual([]);
  }
  expect(session.selectNamespace(alternateNamespace.id)).toBe(true);
  expect(commits).toEqual([{ next: { refId: "A", namespaceId: alternateNamespace.id }, run: true }]);
});

test("EditorSession.start seeds normally after stop invalidates the previous discovery", async () => {
  const target: BayouQuery = { refId: "A" };
  const first = Promise.withResolvers<BayouNamespaceSummary[]>();
  const second = Promise.withResolvers<BayouNamespaceSummary[]>();
  let requests = 0;
  const definition = metric(defaultNamespace.id, "current-metric");
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: () => (++requests === 1 ? first : second).promise,
      getQueryDefinitions: async () => [definition], getLabelValues: async () => [] },
    changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  const started = session.start();
  session.stop();
  const restarted = session.start();
  first.resolve([alternateNamespace]);
  await started;
  expect(commits).toEqual([]);
  expect(session.snapshot().namespacesLoading).toBe(true);
  second.resolve([defaultNamespace]);
  await restarted;
  expect(commits).toEqual([
    { next: { refId: "A", namespaceId: defaultNamespace.id }, run: false },
    { next: { refId: "A", namespaceId: defaultNamespace.id, definitionId: definition.definitionId, sourceKind: "metric",
      version: { mode: "current" }, aggregations: [{ kind: "sum" }], filters: [] }, run: true },
  ]);
});

test("initial discovery seeds only a genuinely empty target, not a preexisting draft without a definition", async () => {
  const definition = metric(defaultNamespace.id, "first");
  for (const namespaceId of [undefined, defaultNamespace.id]) {
    for (const draft of [{}, { filters: [{ label: "region", op: "in" as const, values: [] }] }, { timeMode: "range" as const }]) {
      const target = { refId: "A", namespaceId, ...draft };
      const commits: BayouQuery[] = [];
      const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
        datasource: { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [definition], getLabelValues: async () => [] },
        changed: () => {}, commit: next => commits.push(next) });
      await session.start();
      if (Object.keys(draft).length) {
        expect(session.query()).toBe(target);
        expect(commits).toEqual([]);
      } else {
        expect(session.query()).toMatchObject({ namespaceId: defaultNamespace.id, definitionId: definition.definitionId });
      }
    }
  }
});

test.each([false, true])("a stale prop (normalized copy: %s) cannot acknowledge a round-trip Builder edit", normalized => {
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, aggregations: [{ kind: "sum" }] };
  const datasource = { getNamespaces: async () => [defaultNamespace], getQueryDefinitions: async () => [], getLabelValues: async () => [] };
  const session = new EditorSession({ datasource, query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    changed: () => {}, commit: () => {} });
  session.patchTarget({ aggregations: [{ kind: "sum" }, { kind: "avg" }] });
  const intermediate = session.query();
  session.patchTarget({ aggregations: [{ kind: "sum" }] });
  const reverted = session.query();
  session.synchronizeQuery(normalized ? { ...target, hide: false, timeMode: "series" } : target);
  session.synchronizeQuery({ ...intermediate, hide: false });
  expect(codeDraftTargetKey(session.query())).toBe(codeDraftTargetKey(reverted));
  session.patchTarget({ bucketSeconds: 120 });
  const latest = session.query();
  session.synchronizeQuery(target);
  session.synchronizeQuery(intermediate);
  expect(session.query()).toBe(latest);
  const ack = { ...latest, hide: false };
  session.synchronizeQuery(ack);
  expect(session.query()).toBe(ack);
  const replacement = { ...ack, definitionId: "external-replacement" };
  session.synchronizeQuery(replacement);
  expect(session.query()).toBe(replacement);
});

test.each([
  ["30s", undefined, true],
  ["2m", "$offset", true],
  [undefined, "$offset", false],
] as const)("namespace seeding reconciles the selected metric's offset ($offset = %s)", async (value, seededOffset, run) => {
  const definition = metric(alternateNamespace.id, "new-metric");
  const target: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, definitionId: "old-metric", offsetSeconds: "$offset" };
  const template = new BayouTemplating(templateService(value === undefined ? {} : { offset: value }));
  const commits: Array<{ next: BayouQuery; run: boolean }> = [];
  const session = new EditorSession({ query: () => target, range: () => ({ from: new Date(0), to: new Date(1) }),
    datasource: { getNamespaces: async () => [defaultNamespace, alternateNamespace], getQueryDefinitions: async () => [definition],
      getLabelValues: async () => [], resolveTemplate: value => template.scalar(value), applyTemplateVariables: query => template.query(query) },
    changed: () => {}, commit: (next, run) => commits.push({ next, run }) });
  await session.start();
  session.selectNamespace(alternateNamespace.id);
  await settle();
  expect(commits).toEqual([
    { next: { refId: "A", namespaceId: alternateNamespace.id, offsetSeconds: "$offset" }, run: true },
    { next: { refId: "A", namespaceId: alternateNamespace.id, definitionId: definition.definitionId, sourceKind: "metric",
      version: { mode: "current" }, aggregations: [{ kind: "sum" }], filters: [],
      ...(seededOffset === undefined ? {} : { offsetSeconds: seededOffset }) }, run },
  ]);
});
