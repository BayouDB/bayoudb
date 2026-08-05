import { describe, expect, test } from "bun:test";

import { grafanaDashboardUrl, grafanaExploreUrl, type GrafanaBridgeConfig } from "./grafana";

const config: GrafanaBridgeConfig = {
  origin: "http://127.0.0.1:3001",
  datasourceUid: "bayoudb-demo",
  orgId: 1,
  dashboardUid: "bayoudb-demo-dashboard",
};

describe("Grafana bridge URLs", () => {
  test("encodes a current metric query in the schemaVersion 1 panes contract", () => {
    const url = new URL(grafanaExploreUrl(config, {
      kind: "metric",
      namespaceId: "namespace-1",
      definitionId: "definition-1",
      granularitySeconds: 30,
      valueType: "numeric",
      labels: ["region"],
    }));
    const panes = JSON.parse(url.searchParams.get("panes")!);

    expect(url.pathname).toBe("/explore");
    expect(url.searchParams.get("schemaVersion")).toBe("1");
    expect(panes.bayou.queries[0]).toEqual({
      refId: "A",
      datasource: { uid: "bayoudb-demo", type: "bayoudb-datasource" },
      namespaceId: "namespace-1",
      sourceKind: "metric",
      definitionId: "definition-1",
      version: { mode: "current" },
      bucketSeconds: 30,
      filters: [],
      aggregations: [{ kind: "sum", groupBy: ["region"] }],
    });
  });

  test("links the configured demo dashboard", () => {
    expect(grafanaDashboardUrl(config)).toBe("http://127.0.0.1:3001/d/bayoudb-demo-dashboard?orgId=1");
  });
});
