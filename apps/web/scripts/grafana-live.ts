import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { FullStackFixture } from "../integration/full-stack-fixture";

const root = path.resolve(process.cwd(), "../..");
const pluginRoot = path.join(root, "apps/grafana-datasource");
const grafanaPort = Number(process.env.GRAFANA_PORT ?? 3001);
const grafanaOrigin = `http://127.0.0.1:${grafanaPort}`;
const admin = process.env.BAYOU_ADMIN_USERNAME ?? "admin";
const password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const auth = `Basic ${Buffer.from(`${admin}:${password}`).toString("base64")}`;
const queryKey = `byq_${"G".repeat(43)}`;

function run(command: string[], environment: Record<string, string> = {}, cwd = root): void {
  const result = Bun.spawnSync(command, { cwd, env: { ...process.env, ...environment }, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${result.exitCode})`);
}

async function grafana(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${grafanaOrigin}${pathname}`, { ...init, headers: { authorization: auth, "content-type": "application/json", ...init.headers } });
}

async function main(): Promise<void> {
  const previous = process.env.BAYOU_QUERY_KEY_SHA256;
  process.env.BAYOU_QUERY_KEY_SHA256 = createHash("sha256").update(queryKey).digest("hex");
  const fixture = await FullStackFixture.start();
  let composeStarted = false;
  try {
    const cookie = await fixture.login();
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Grafana runtime fixture",
      selectors: [{ path: "grafana", expected: { type: "boolean", value: true } }],
      timestampSource: { kind: "wallClock" },
    });
    const definition = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      name: "Grafana runtime numeric",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "value",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 30,
      labels: [{ name: "region", path: "region" }],
      timestampSource: { kind: "wallClock" },
    });
    await fixture.clickhouse(`INSERT INTO metrics_ingest (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('${definition.value.metricId}', now() - INTERVAL 60 SECOND, now() - INTERVAL 55 SECOND, 30, 901, map('region','us'), 10),
      ('${definition.value.metricId}', now() - INTERVAL 30 SECOND, now() - INTERVAL 25 SECOND, 30, 902, map('region','us'), 20)`, fixture.clickhouseDatabase);

    run([process.execPath, "run", "scripts/build.mjs"], {
      BAYOU_GRAFANA_API_URL: `http://host.docker.internal:${new URL(fixture.controlOrigin).port}`,
      BAYOU_GRAFANA_ALLOW_LOCAL_HTTP: "1",
    }, pluginRoot);
    run(["docker", "compose", "-f", "docker/compose.yaml", "-f", "docker/compose.demo.yaml", "up", "-d", "--force-recreate", "--wait", "--wait-timeout", "180", "grafana"], { GRAFANA_PORT: String(grafanaPort) });
    composeStarted = true;

    const plugin = await grafana("/api/plugins/bayoudb-datasource/settings");
    if (!plugin.ok) throw new Error(`Grafana did not load plugin (${plugin.status}): ${await plugin.text()}`);
    const create = await grafana("/api/datasources", {
      method: "POST",
      body: JSON.stringify({
        name: "BayouDB runtime acceptance",
        uid: "bayou-runtime-acceptance",
        type: "bayoudb-datasource",
        access: "proxy",
        jsonData: { healthDefinitionId: definition.value.definitionId },
        secureJsonData: { queryKey },
      }),
    });
    if (!create.ok && create.status !== 409) throw new Error(`Grafana datasource provisioning failed (${create.status}): ${await create.text()}`);
    const visible = await grafana("/api/datasources/uid/bayou-runtime-acceptance");
    const visibleText = await visible.text();
    if (!visible.ok || visibleText.includes(queryKey)) throw new Error("Grafana exposed secureJsonData in datasource JSON");
    const visibleJson = JSON.parse(visibleText) as { secureJsonFields?: { queryKey?: boolean } };
    if (!visibleJson.secureJsonFields?.queryKey) throw new Error("Grafana did not report the encrypted query key as configured");

    const to = new Date();
    const from = new Date(to.getTime() - 5 * 60_000);
    const query = async (aggregation: unknown) => grafana("/api/datasources/proxy/uid/bayou-runtime-acceptance/bayou/api/query/v1", {
      method: "POST",
      body: JSON.stringify({
        definitionId: definition.value.definitionId,
        version: { mode: "current" },
        from: from.toISOString(),
        to: to.toISOString(),
        bucketSeconds: 30,
        aggregation,
        groupBy: ["region"],
        filters: [],
        seriesLimit: 1_000,
        pointLimit: 50_000,
      }),
    });
    const scalar = await query({ kind: "sum" });
    const scalarJson = await scalar.json() as { series?: unknown[] };
    if (!scalar.ok || scalarJson.series?.length !== 1) throw new Error(`Grafana scalar proxy query failed (${scalar.status})`);
    const percentiles = await query({ kind: "percentiles", values: [0.5, 0.99] });
    const percentileJson = await percentiles.json() as { series?: unknown[] };
    if (!percentiles.ok || percentileJson.series?.length !== 1) throw new Error(`Grafana percentile proxy query failed (${percentiles.status})`);

    const dashboard = await grafana("/api/dashboards/db", {
      method: "POST",
      body: JSON.stringify({ overwrite: true, dashboard: {
        id: null, uid: "bayou-runtime-acceptance", title: "BayouDB runtime acceptance", schemaVersion: 42,
        time: { from: "now-5m", to: "now" },
        panels: [
          { id: 1, title: "Bayou scalar frame", type: "timeseries", datasource: { type: "bayoudb-datasource", uid: "bayou-runtime-acceptance" }, gridPos: { h: 8, w: 12, x: 0, y: 0 }, targets: [{ refId: "A", definitionId: definition.value.definitionId, version: { mode: "current" }, aggregations: [{ kind: "sum", groupBy: ["region"] }, { kind: "max", groupBy: ["region"] }], bucketSeconds: 30, filters: [] }] },
          { id: 2, title: "Bayou percentile frames", type: "timeseries", datasource: { type: "bayoudb-datasource", uid: "bayou-runtime-acceptance" }, gridPos: { h: 8, w: 12, x: 12, y: 0 }, targets: [{ refId: "B", definitionId: definition.value.definitionId, version: { mode: "current" }, aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }], bucketSeconds: 30, filters: [] }] },
        ],
      } }),
    });
    if (!dashboard.ok) throw new Error(`Grafana dashboard provisioning failed (${dashboard.status}): ${await dashboard.text()}`);

    const { chromium } = await import("@playwright/test");
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`${grafanaOrigin}/login`);
      const loginStatus = await page.evaluate(async ({ admin, password }) => (await fetch("/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: admin, password }),
      })).status, { admin, password });
      if (loginStatus !== 200) throw new Error(`Grafana browser login failed (${loginStatus})`);
      await page.goto(`${grafanaOrigin}/connections/datasources/edit/bayou-runtime-acceptance`);
      await page.getByRole("button", { name: /save & test/i }).click();
      await page.getByText(/Query API is reachable and the machine credential is authorized/i).waitFor({ timeout: 30_000 });

      const proxyResponses: number[] = [];
      page.on("response", (response) => {
        if (response.url().includes("/api/datasources/proxy/uid/bayou-runtime-acceptance/")) proxyResponses.push(response.status());
      });
      await page.goto(`${grafanaOrigin}/d/bayou-runtime-acceptance/bayoudb-runtime-acceptance?orgId=1&refresh=5s`);
      await page.getByText("Bayou scalar frame", { exact: true }).waitFor({ timeout: 30_000 });
      await page.getByText("us", { exact: true }).first().waitFor({ timeout: 30_000 });
      await page.getByText(/sum v1 region=us/).waitFor({ timeout: 30_000 });
      await page.getByText(/max v1 region=us/).waitFor({ timeout: 30_000 });
      await page.getByText(/p50 v1 region=us/).waitFor({ timeout: 30_000 });
      await page.getByText(/p99 v1 region=us/).waitFor({ timeout: 30_000 });
      // Two panels, three selected functions: sum + max fan out on panel 1, percentiles on panel 2.
      if (proxyResponses.filter((status) => status === 200).length < 3) throw new Error(`Grafana panels produced ${proxyResponses.length} proxy responses`);
    } finally {
      await browser.close();
    }

    await fixture.restartControlPlane({ BAYOU_QUERY_KEY_SHA256: "" });
    const revoked = await query({ kind: "count" });
    const revokedText = await revoked.text();
    // Grafana intentionally maps an upstream 401 to its datasource-proxy 400.
    if (revoked.status !== 400 || !revokedText.includes("Authentication to data source failed")) {
      throw new Error(`Revoked Grafana key was not rejected by the proxy (${revoked.status}): ${revokedText}`);
    }

    const evidence = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      grafanaVersion: "12.4.6",
      pluginLoaded: true,
      datasourceProvisionedWithSecureJsonData: true,
      secureKeyAbsentFromDatasourceJson: true,
      proxyAuthorizationAccepted: true,
      scalarQueryAccepted: true,
      percentileQueryAccepted: true,
      saveAndTestSucceededInBrowser: true,
      scalarPanelFrameRenderedInBrowser: true,
      percentilePanelFramesRenderedInBrowser: true,
      revokedKeyRejectedAfterControlPlaneRestart: true,
    };
    const output = path.join(root, "target/benchmark-results/grafana-runtime-local.json");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    if (composeStarted) {
      try { run(["docker", "compose", "-f", "docker/compose.yaml", "-f", "docker/compose.demo.yaml", "stop", "grafana"], { GRAFANA_PORT: String(grafanaPort) }); } catch { /* retain original failure */ }
    }
    await fixture.stop();
    if (previous === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256;
    else process.env.BAYOU_QUERY_KEY_SHA256 = previous;
  }
}

await main();
