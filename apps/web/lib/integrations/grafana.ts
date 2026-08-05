export type GrafanaBridgeConfig = {
  origin: string;
  datasourceUid: string;
  orgId: number;
  dashboardUid: string | null;
};

export type GrafanaExploreSource =
  | { kind: "metric"; namespaceId: string; definitionId: string; granularitySeconds: number; valueType: "numeric" | "string"; labels: string[] }
  | { kind: "derived_metric"; namespaceId: string; definitionId: string; granularitySeconds: number; dimensions: string[] };

export function grafanaExploreUrl(config: GrafanaBridgeConfig, source: GrafanaExploreSource): string {
  const url = new URL("/explore", config.origin);
  const query = source.kind === "metric"
    ? {
        refId: "A",
        datasource: { uid: config.datasourceUid, type: "bayoudb-datasource" },
        namespaceId: source.namespaceId,
        sourceKind: source.kind,
        definitionId: source.definitionId,
        version: { mode: "current" },
        bucketSeconds: source.granularitySeconds,
        filters: [],
        aggregations: [{ kind: source.valueType === "numeric" ? "sum" : "approx_distinct", groupBy: source.labels }],
      }
    : {
        refId: "A",
        datasource: { uid: config.datasourceUid, type: "bayoudb-datasource" },
        namespaceId: source.namespaceId,
        sourceKind: source.kind,
        definitionId: source.definitionId,
        version: { mode: "current" },
        bucketSeconds: source.granularitySeconds,
        filters: [],
        groupBy: source.dimensions,
      };
  url.searchParams.set("schemaVersion", "1");
  url.searchParams.set("orgId", String(config.orgId));
  url.searchParams.set("panes", JSON.stringify({ bayou: { datasource: config.datasourceUid, queries: [query], range: { from: "now-1h", to: "now" } } }));
  return url.toString();
}

export function grafanaDashboardUrl(config: GrafanaBridgeConfig): string | null {
  if (!config.dashboardUid) return null;
  const url = new URL(`/d/${encodeURIComponent(config.dashboardUid)}`, config.origin);
  url.searchParams.set("orgId", String(config.orgId));
  return url.toString();
}
