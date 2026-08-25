import "server-only";

import type { GrafanaBridgeConfig } from "./grafana";

type GrafanaEnv = Record<string, string | undefined>;

export function readGrafanaBridgeConfig(env: GrafanaEnv = process.env): GrafanaBridgeConfig | null {
  const origin = env.BAYOU_GRAFANA_URL?.trim();
  const datasourceUid = env.BAYOU_GRAFANA_DATASOURCE_UID?.trim();
  const orgIdText = env.BAYOU_GRAFANA_ORG_ID?.trim();
  if (!origin && !datasourceUid && !orgIdText) return null;
  if (!origin || !datasourceUid || !orgIdText) throw new Error("Grafana Explore requires BAYOU_GRAFANA_URL, BAYOU_GRAFANA_DATASOURCE_UID, and BAYOU_GRAFANA_ORG_ID together");

  const url = new URL(origin);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  const demoHttp = url.protocol === "http:" && env.BAYOU_DEMO_MODE === "1";
  const developmentLoopbackHttp =
    url.protocol === "http:" && loopback && env.NODE_ENV !== "production";
  if (url.protocol !== "https:" && !developmentLoopbackHttp && !demoHttp) {
    throw new Error("BAYOU_GRAFANA_URL must use HTTPS; loopback HTTP is development-only");
  }
  const orgId = Number(orgIdText);
  if (!Number.isSafeInteger(orgId) || orgId <= 0) throw new Error("BAYOU_GRAFANA_ORG_ID must be a positive integer");
  if (!/^[A-Za-z0-9._-]+$/.test(datasourceUid)) throw new Error("BAYOU_GRAFANA_DATASOURCE_UID is invalid");

  return {
    origin: url.origin,
    datasourceUid,
    orgId,
    dashboardUid: env.BAYOU_GRAFANA_DASHBOARD_UID?.trim() || null,
  };
}
