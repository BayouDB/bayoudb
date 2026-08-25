import { describe, expect, test } from "bun:test";

import { grafanaDashboardUrl, grafanaExploreUrl, type GrafanaBridgeConfig } from "./grafana";
import { readGrafanaBridgeConfig } from "./grafana-config";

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

describe("Grafana bridge configuration", () => {
  const lanEnvironment = {
    BAYOU_GRAFANA_URL: "http://192.0.2.10:3001",
    BAYOU_GRAFANA_DATASOURCE_UID: "bayoudb-demo",
    BAYOU_GRAFANA_ORG_ID: "1",
    BAYOU_GRAFANA_DASHBOARD_UID: "bayoudb-demo-dashboard",
    NODE_ENV: "production",
  };

  test("uses trusted-LAN HTTP for dashboard and Explore links only in exact demo mode", () => {
    const demoConfig = readGrafanaBridgeConfig({
      ...lanEnvironment,
      BAYOU_DEMO_MODE: "1",
    });
    expect(demoConfig).not.toBeNull();
    expect(grafanaDashboardUrl(demoConfig!)).toBe(
      "http://192.0.2.10:3001/d/bayoudb-demo-dashboard?orgId=1",
    );
    expect(new URL(grafanaExploreUrl(demoConfig!, {
      kind: "metric",
      namespaceId: "namespace-1",
      definitionId: "definition-1",
      granularitySeconds: 30,
      valueType: "numeric",
      labels: [],
    })).origin).toBe("http://192.0.2.10:3001");
  });

  test("rejects the same LAN HTTP URL outside demo mode", () => {
    expect(() => readGrafanaBridgeConfig(lanEnvironment)).toThrow(
      "BAYOU_GRAFANA_URL must use HTTPS",
    );
  });

  test("continues to accept HTTPS outside demo mode", () => {
    expect(readGrafanaBridgeConfig({
      ...lanEnvironment,
      BAYOU_GRAFANA_URL: "https://grafana.example.test",
    })?.origin).toBe("https://grafana.example.test");
  });
});
