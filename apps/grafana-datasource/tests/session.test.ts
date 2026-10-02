import { expect, test } from "bun:test";

import { EditorSession, type EditorSessionHost } from "../src/session";
import type { BayouDefinitionMetadata, BayouNamespaceSummary, BayouQuery } from "../src/types";

const defaultNamespace: BayouNamespaceSummary = { id: "namespace-default", name: "default", isDefault: true };
const alternateNamespace: BayouNamespaceSummary = { id: "namespace-alternate", name: "alternate", isDefault: false };

function metric(namespaceId: string, definitionId: string): BayouDefinitionMetadata {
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
    filters: [],
    aggregations: [{ kind: "sum" }],
    version: { mode: "current" },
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
  let propTarget: BayouQuery = { refId: "A" };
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

test("chart equations survive discovery and clear all metric pins on a namespace change", async () => {
  let query: BayouQuery = { refId: "A", namespaceId: defaultNamespace.id, sourceKind: "inline_equation", equation: {
    expression: "A * 100", groupBy: ["region"], inputs: [{ slot: 0, definitionId: "original", version: 1, aggregation: { kind: "sum" }, filters: [] }],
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
  expect(query.equation).toEqual({ expression: "A * 100", name: undefined, inputs: [{ slot: 0, aggregation: { kind: "sum" }, filters: [] }] });
  expect(query.definitionId).toBeUndefined();
});
