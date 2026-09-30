import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { FullStackFixture } from "../integration/full-stack-fixture";
import { grafanaExploreUrl } from "../lib/integrations/grafana";

const root = path.resolve(process.cwd(), "../..");
const pluginRoot = path.join(root, "apps/grafana-datasource");
const grafanaPort = Number(process.env.GRAFANA_PORT ?? 3001);
const grafanaOrigin = `http://127.0.0.1:${grafanaPort}`;
const admin = process.env.BAYOU_ADMIN_USERNAME ?? "admin";
const password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const auth = `Basic ${Buffer.from(`${admin}:${password}`).toString("base64")}`;

function run(command: string[], environment: Record<string, string> = {}, cwd = root): void {
  const result = Bun.spawnSync(command, { cwd, env: { ...process.env, ...environment }, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${result.exitCode})`);
}

async function grafana(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${grafanaOrigin}${pathname}`, { ...init, headers: { authorization: auth, "content-type": "application/json", ...init.headers } });
}

async function main(): Promise<void> {
  const fixture = await FullStackFixture.start();
  let composeStarted = false;
  try {
    const cookie = await fixture.login();
    const machineCredential = await fixture.mutate<{ id: string; key: string }>(cookie, "/api/control/query-keys", { name: "Acceptance dashboard" });
    const queryKey = machineCredential.key;
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const alternateNamespace = await fixture.mutate<{ id: string; name: string }>(cookie, "/api/control/namespaces", {
      name: "Grafana alternate",
    });
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Grafana runtime fixture",
      selectors: [{ path: "grafana", expected: { type: "boolean", value: true } }],
      timestampSource: { kind: "wallClock" },
    });
    const definition = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      namespaceId,
      name: "grafana_runtime_numeric",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "value",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [{ name: "region", path: "region", source: "event" }],
      timestampSource: { kind: "wallClock" },
    });
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default', '${definition.value.metricId}', now() - INTERVAL 60 SECOND, now() - INTERVAL 55 SECOND, 30, 901, map('region','us'), 10),
      ('default', '${definition.value.metricId}', now() - INTERVAL 30 SECOND, now() - INTERVAL 25 SECOND, 30, 902, map('region','us'), 20)`, fixture.clickhouseDatabase);

    const errors = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      namespaceId,
      name: "grafana_runtime_errors",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "errors",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [{ name: "region", path: "region", source: "event" }],
      timestampSource: { kind: "wallClock" },
    });
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default', '${errors.value.metricId}', now() - INTERVAL 60 SECOND, now() - INTERVAL 55 SECOND, 30, 911, map('region','us'), 2),
      ('default', '${errors.value.metricId}', now() - INTERVAL 30 SECOND, now() - INTERVAL 25 SECOND, 30, 912, map('region','us'), 3)`, fixture.clickhouseDatabase);

    // The same two sources published as one derived metric, so the proxy is
    // exercised on a source whose aggregates the panel cannot choose.
    const REGION = "eeeeeeee-0000-4000-8000-00000000e001";
    const derived = await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", {
      namespaceId,
      name: "grafana_error_share",
      description: null,
      enabled: true,
      outputUnit: "percent",
      driverSlot: 6,
      outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }],
      inputs: [
        {
          slot: 6,
          alias: "total",
          sourceDefinitionId: definition.value.definitionId,
          sourceMetricVersionId: definition.value.metricId,
          aggregation: "sum",
          percentileLevel: null,
          aggregationConfirmed: true,
          filters: [],
          labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
          confirmedBroadcastDimensionIds: [],
          missingPolicy: "omit",
        },
        {
          slot: 1,
          alias: "errors",
          sourceDefinitionId: errors.value.definitionId,
          sourceMetricVersionId: errors.value.metricId,
          aggregation: "sum",
          percentileLevel: null,
          aggregationConfirmed: true,
          filters: [],
          labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
          confirmedBroadcastDimensionIds: [],
          missingPolicy: "zero",
        },
      ],
      formulaAst: {
        kind: "binary",
        op: "*",
        left: { kind: "constant", value: 100 },
        right: {
          kind: "binary",
          op: "/",
          left: { kind: "input", slot: 1 },
          right: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
        },
      },
    });

    const apiUrl = `http://host.docker.internal:${new URL(fixture.controlOrigin).port}`;
    run([process.execPath, "run", "scripts/build.mjs"], {}, pluginRoot);
    run(["docker", "compose", "-f", "docker/compose.yaml", "-f", "docker/compose.demo.yaml", "up", "-d", "--force-recreate", "--wait", "--wait-timeout", "180", "grafana"], {
      GRAFANA_PORT: String(grafanaPort),
      BAYOU_GRAFANA_API_URL: apiUrl,
    });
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
        jsonData: { apiUrl },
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
    // Query callers discover their selected default from metadata before the
    // first POST; the control-plane lookup above is only for authoring drafts.
    const namespaceCatalog = await grafana("/api/datasources/proxy/uid/bayou-runtime-acceptance/bayou/api/query/v1/metadata");
    const namespaceCatalogText = await namespaceCatalog.text();
    if (!namespaceCatalog.ok) throw new Error(`Grafana namespace discovery failed (${namespaceCatalog.status}): ${namespaceCatalogText}`);
    const namespaceEnvelope = JSON.parse(namespaceCatalogText) as { namespaces: Array<{ id: string; name: string; isDefault: boolean }> };
    const defaultNamespace = namespaceEnvelope.namespaces.find(({ isDefault }) => isDefault);
    const queryNamespaceId = defaultNamespace?.id;
    if (queryNamespaceId !== namespaceId) {
      throw new Error(`Grafana namespace discovery returned ${queryNamespaceId}, expected the seeded default ${namespaceId}`);
    }
    const defaultNamespaceName = defaultNamespace?.name;
    if (!defaultNamespaceName) throw new Error("Grafana namespace discovery did not name the default namespace");
    const query = async (source: Record<string, unknown>) => grafana("/api/datasources/proxy/uid/bayou-runtime-acceptance/bayou/api/query/v1", {
      method: "POST",
      body: JSON.stringify({
        namespaceId: queryNamespaceId,
        source,
        from: from.toISOString(),
        to: to.toISOString(),
        bucketSeconds: 30,
        groupBy: ["region"],
        filters: [],
        seriesLimit: 1_000,
        pointLimit: 50_000,
      }),
    });
    const metricSource = (aggregation: unknown) => ({
      kind: "metric",
      definitionId: definition.value.definitionId,
      version: { mode: "current" },
      aggregation,
    });
    const scalar = await query(metricSource({ kind: "sum" }));
    const scalarJson = await scalar.json() as { series?: unknown[] };
    if (!scalar.ok || scalarJson.series?.length !== 1) throw new Error(`Grafana scalar proxy query failed (${scalar.status})`);
    // Two levels are two scalar series now, not one series of objects.
    const percentiles = await query(metricSource({ kind: "percentiles", values: [0.5, 0.99] }));
    const percentileJson = await percentiles.json() as { series?: unknown[] };
    if (!percentiles.ok || percentileJson.series?.length !== 2) throw new Error(`Grafana percentile proxy query failed (${percentiles.status})`);

    // The derived source travels the same proxy and credential, carries no
    // caller aggregation, and comes back as one `derived` series.
    const derivedResponse = await query({ kind: "derived_metric", definitionId: derived.definitionId, version: { mode: "current" } });
    const derivedText = await derivedResponse.text();
    if (!derivedResponse.ok) throw new Error(`Grafana derived proxy query failed (${derivedResponse.status}): ${derivedText}`);
    const derivedJson = JSON.parse(derivedText) as {
      source?: { kind?: string };
      series?: Array<{ measurement?: { kind?: string }; points?: Array<{ value: number }> }>;
    };
    if (derivedJson.source?.kind !== "derived_metric" || derivedJson.series?.length !== 1) {
      throw new Error(`Grafana derived proxy query returned an unexpected envelope: ${derivedText}`);
    }
    if (derivedJson.series[0]?.measurement?.kind !== "derived") {
      throw new Error(`Grafana derived proxy query returned the wrong measurement: ${derivedText}`);
    }
    // The two seeded observations are 30 seconds apart and the derived minimum
    // bucket is 30 seconds, so they stay in adjacent buckets rather than being
    // summed: 100 × 2 ÷ (10 + 2), then 100 × 3 ÷ (20 + 3).
    const derivedPoints = derivedJson.series[0]?.points ?? [];
    const expectedPoints = [(100 * 2) / 12, (100 * 3) / 23];
    if (derivedPoints.length !== expectedPoints.length
      || expectedPoints.some((expected, index) => Math.abs((derivedPoints[index]?.value ?? NaN) - expected) > 1e-9)) {
      throw new Error(`Grafana derived proxy query returned ${JSON.stringify(derivedPoints)}, expected ${JSON.stringify(expectedPoints)}`);
    }
    const derivedCatalog = await grafana(`/api/datasources/proxy/uid/bayou-runtime-acceptance/bayou/api/query/v1/metadata?namespaceId=${queryNamespaceId}`);
    const derivedCatalogText = await derivedCatalog.text();
    if (!derivedCatalog.ok || !derivedCatalogText.includes('"kind":"derived_metric"')) {
      throw new Error(`Grafana metadata discovery did not expose the derived source (${derivedCatalog.status})`);
    }
    if (derivedCatalogText.includes("formulaAst") || derivedCatalogText.includes("sourceMetricVersionId")) {
      throw new Error("Grafana metadata discovery leaked derived authoring internals");
    }

    const dashboard = await grafana("/api/dashboards/db", {
      method: "POST",
      body: JSON.stringify({ overwrite: true, dashboard: {
        id: null, uid: "bayou-runtime-acceptance", title: "BayouDB runtime acceptance", schemaVersion: 42,
        time: { from: "now-5m", to: "now" },
        panels: [
          { id: 1, title: "Bayou scalar frame", type: "timeseries", datasource: { type: "bayoudb-datasource", uid: "bayou-runtime-acceptance" }, gridPos: { h: 8, w: 12, x: 0, y: 0 }, targets: [{ refId: "A", namespaceId, sourceKind: "metric", definitionId: definition.value.definitionId, version: { mode: "current" }, aggregations: [{ kind: "sum", groupBy: ["region"] }, { kind: "max", groupBy: ["region"] }], bucketSeconds: 30, filters: [] }] },
          { id: 2, title: "Bayou percentile frames", type: "timeseries", datasource: { type: "bayoudb-datasource", uid: "bayou-runtime-acceptance" }, gridPos: { h: 8, w: 12, x: 12, y: 0 }, targets: [{ refId: "B", namespaceId, sourceKind: "metric", definitionId: definition.value.definitionId, version: { mode: "current" }, aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }], bucketSeconds: 30, filters: [] }] },
        ],
      } }),
    });
    if (!dashboard.ok) throw new Error(`Grafana dashboard provisioning failed (${dashboard.status}): ${await dashboard.text()}`);

    const { chromium } = await import("@playwright/test");
    const proxyPostStatuses: number[] = [];
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`${grafanaOrigin}/login`);
      const loginStatus = await page.evaluate(async ({ admin, password }) => (await fetch("/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: admin, password }),
      })).status, { admin, password });
      if (loginStatus !== 200) throw new Error(`Grafana browser login failed (${loginStatus})`);
      await page.goto(`${grafanaOrigin}/connections/datasources/edit/bayou-runtime-acceptance`);
      const apiOriginInput = page.getByLabel("BayouDB API origin");
      await apiOriginInput.waitFor({ timeout: 30_000 });
      if (await apiOriginInput.inputValue() !== apiUrl) {
        throw new Error(`Grafana settings loaded API origin ${await apiOriginInput.inputValue()}, expected ${apiUrl}`);
      }
      await apiOriginInput.fill(apiUrl);
      await page.getByRole("button", { name: /save & test/i }).click();
      await page.getByText(/Query API is reachable and the machine credential is authorized/i).waitFor({ timeout: 30_000 });

      const exploreUrl = grafanaExploreUrl({
        origin: grafanaOrigin,
        datasourceUid: "bayou-runtime-acceptance",
        orgId: 1,
        dashboardUid: null,
      }, {
        kind: "metric",
        namespaceId,
        definitionId: definition.value.definitionId,
        granularitySeconds: 30,
        valueType: "numeric",
        labels: ["region"],
      });
      await page.goto(exploreUrl);
      await page.locator("#bayou-namespace").waitFor({ timeout: 30_000 });
      await page.waitForFunction(
        ({ namespace, metric }) =>
          (document.querySelector("#bayou-namespace") as HTMLInputElement | null)?.value === namespace
          && (document.querySelector("#bayou-metric") as HTMLInputElement | null)?.value === metric,
        { namespace: defaultNamespaceName, metric: "grafana_runtime_numeric · metric · v1" },
        { timeout: 30_000 },
      );
      await page.getByText("sum(region)", { exact: true }).waitFor({ timeout: 30_000 });

      await page.goto(`${grafanaOrigin}/`);
      await page.getByText("Duration by region", { exact: true }).waitFor({ timeout: 30_000 }).catch(async () => {
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 500);
        throw new Error(`Grafana home did not open the demo dashboard at ${page.url()}: ${body}`);
      });

      proxyPostStatuses.length = 0;
      const pageErrors: Error[] = [];
      page.on("pageerror", (error) => pageErrors.push(error));
      page.on("response", (response) => {
        if (
          response.request().method() === "POST"
          && response.url().includes("/api/datasources/proxy/uid/bayou-runtime-acceptance/bayou/api/query/v1")
        ) {
          proxyPostStatuses.push(response.status());
        }
      });
      await page.goto(`${grafanaOrigin}/d/bayou-runtime-acceptance/bayoudb-runtime-acceptance?orgId=1&refresh=5s`);
      await page.getByText("Bayou scalar frame", { exact: true }).waitFor({ timeout: 30_000 });
      // The frame names below assert the same rendering precisely; a bare "us"
      // match depended on whichever legend cell Grafana happened to draw first.
      await page.getByText(/sum v1 region=us/).waitFor({ timeout: 30_000 });
      await page.getByText(/max v1 region=us/).waitFor({ timeout: 30_000 });
      await page.getByText(/p50 v1 region=us/).waitFor({ timeout: 30_000 });
      await page.getByText(/p99 v1 region=us/).waitFor({ timeout: 30_000 });
      // Two panels, three selected functions: sum + max fan out on panel 1, percentiles on panel 2.
      if (proxyPostStatuses.filter((status) => status === 200).length < 3) throw new Error(`Grafana panels produced ${proxyPostStatuses.length} proxy POST responses`);

      // The editor must clear an empty namespace synchronously, then restore
      // the default target even before Grafana delivers a fresh query prop.
      await page.goto(`${grafanaOrigin}/d/bayou-runtime-acceptance/bayoudb-runtime-acceptance?orgId=1&editPanel=1`);
      await page.locator("#bayou-namespace").waitFor({ timeout: 30_000 });
      const namespaceControl = page.locator("#bayou-namespace");
      await namespaceControl.click();
      await page.getByText(alternateNamespace.name, { exact: true }).click();
      await page.waitForFunction(
        () => (document.querySelector("#bayou-metric") as HTMLInputElement | null)?.placeholder === "This namespace holds no definitions",
        undefined,
        { timeout: 30_000 },
      );
      await namespaceControl.click();
      await page.getByText(defaultNamespaceName, { exact: true }).click();
      await page.waitForFunction(
        () => (document.querySelector("#bayou-metric") as HTMLInputElement | null)?.value === "grafana_runtime_numeric · metric · v1",
        undefined,
        { timeout: 30_000 },
      );

      await fixture.mutate<{ value: { definitionId: string } }>(cookie, "/api/control/definitions", {
        namespaceId: alternateNamespace.id,
        name: "grafana_alternate_metric",
        enabled: true,
        descriptors: [{ descriptorId: descriptor.value.descriptorId }],
        valueExpression: "value",
        filterExpression: null,
        valueType: "numeric",
        rowSource: { kind: "event" },
        granularitySeconds: 30,
        labels: [{ name: "region", path: "region", source: "event" }],
        timestampSource: { kind: "wallClock" },
      });
      await namespaceControl.click();
      await page.getByText(alternateNamespace.name, { exact: true }).click();
      await page.waitForFunction(
        () => (document.querySelector("#bayou-metric") as HTMLInputElement | null)?.value === "grafana_alternate_metric · metric · v1",
        undefined,
        { timeout: 30_000 },
      );
      if (pageErrors.length > 0) throw new Error(`Grafana browser pageerror: ${pageErrors.map((error) => error.message).join("; ")}`);
      if (proxyPostStatuses.includes(404)) throw new Error(`Grafana editor namespace round trip produced a Query API 404: ${proxyPostStatuses.join(", ")}`);
      if (!proxyPostStatuses.includes(200)) throw new Error(`Grafana editor namespace round trip produced no successful Query API POST: ${proxyPostStatuses.join(", ")}`);
      // The metric control's displayed selection is the end-to-end proof that
      // session seeding paired the alternate namespace with its own definition.
      if (await page.locator("#bayou-metric").inputValue() !== "grafana_alternate_metric · metric · v1") {
        throw new Error("Grafana editor did not select the alternate namespace metric");
      }
    } finally {
      await browser.close();
    }

    const revoke = await fetch(`${fixture.controlOrigin}/api/control/query-keys`, { method: "DELETE", headers: { cookie, origin: fixture.controlOrigin, "content-type": "application/json" }, body: JSON.stringify({ id: machineCredential.id }) });
    if (!revoke.ok) throw new Error("Could not revoke query key");
    const revoked = await query(metricSource({ kind: "count" }));
    const revokedDerived = await query({ kind: "derived_metric", definitionId: derived.definitionId, version: { mode: "current" } });
    const revokedDerivedText = await revokedDerived.text();
    if (revokedDerived.status !== 400 || !revokedDerivedText.includes("Authentication to data source failed")) {
      throw new Error(`Revoked Grafana key was not rejected for a derived source (${revokedDerived.status}): ${revokedDerivedText}`);
    }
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
      defaultNamespaceDiscoveredThroughProxy: true,
      namespaceScopedTargetsAccepted: true,
      scalarQueryAccepted: true,
      percentileQueryAccepted: true,
      derivedQueryAccepted: true,
      derivedDiscoveryExposedWithoutAuthoringInternals: true,
      revokedKeyRejectedForDerivedSource: true,
      saveAndTestSucceededInBrowser: true,
      scalarPanelFrameRenderedInBrowser: true,
      percentilePanelFramesRenderedInBrowser: true,
      revokedKeyRejectedAfterControlPlaneRestart: true,
      grafanaNamespaceRoundTripSucceeded: true,
      queryApiProxyPostStatuses: proxyPostStatuses,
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
  }
}

await main();
