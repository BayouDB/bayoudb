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
  const initialTarget: BayouQuery = {
    refId: "A",
    namespaceId: defaultNamespace.id,
    definitionId: defaultMetric.definitionId,
    version: { mode: "current" },
    aggregations: [{ kind: "sum" }],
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
  expect(commits.at(-1)).toEqual({ refId: "A", namespaceId: alternateNamespace.id });

  // A rerender carrying the exact stale prop must not replace the namespace-only
  // target that the session just committed.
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
