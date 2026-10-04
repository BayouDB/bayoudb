/** From apps/web: bun --env-file ../../.env ../grafana-datasource/scripts/templating-live.mjs */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "../../web/node_modules/@playwright/test/index.mjs";
import { buildDemoDashboard } from "../../../scripts/demo.mjs";
import { FullStackFixture } from "../../web/integration/full-stack-fixture.ts";
const root = path.resolve(process.cwd(), "../..");
const origin = process.env.BAYOU_TEST_GRAFANA_URL ?? "http://127.0.0.1:3001";
const user = process.env.BAYOU_ADMIN_USERNAME ?? "admin", password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const uid = `templating-${Date.now()}`;
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const grafana = (url, init = {}) => fetch(`${origin}${url}`, { ...init, headers: { authorization: auth, "content-type": "application/json", ...init.headers } });
console.log("Starting isolated templating fixture");
const fixture = await FullStackFixture.start();
let relay, browser, createdDatasource = false, createdDashboard = false;
const evidence = path.join(root, "target/benchmark-results");
try {
  const cookie = await fixture.login();
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const key = await fixture.mutate(cookie, "/api/control/query-keys", { name: "Templating acceptance" });
  const descriptor = await fixture.mutate(cookie, "/api/control/descriptors", { name: "Template fixture", selectors: [{ path: "fixture", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" } });
  const metric = await fixture.mutate(cookie, "/api/control/definitions", { namespaceId, name: "template_metric", enabled: true,
    descriptors: [{ descriptorId: descriptor.value.descriptorId }], valueExpression: "value", filterExpression: null, valueType: "numeric", rowSource: { kind: "event" }, granularitySeconds: 30,
    labels: [{ name: "region", path: "region", source: "event" }, { name: "platform", path: "platform", source: "event" }], timestampSource: { kind: "wallClock" } });
  const producer = await fixture.mutate(cookie, "/api/control/ingestion-keys", { name: "Template producer" });
  const regions = ["us,east", "eu"];
  await fixture.ingestWhenReady(producer.value.apiKey, JSON.stringify({ fixture: true, value: 10, region: regions[0], platform: "web" }));
  await fixture.ingest(producer.value.apiKey, JSON.stringify({ fixture: true, value: 20, region: regions[1], platform: "api" }));
  await expect.poll(async () => (await fixture.metricRecord("template_metric")).rows.length, { timeout: 30_000 }).toBe(2);
  relay = Bun.serve({ hostname: "0.0.0.0", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/query/v1")) return new Response(null, { status: 404 });
    return fetch(`${fixture.controlOrigin}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, body: request.method === "GET" ? undefined : await request.arrayBuffer() });
  } });
  expect((await grafana("/api/datasources", { method: "POST", body: JSON.stringify({ uid, name: uid, type: "bayoudb-datasource", access: "proxy", jsonData: { apiUrl: `http://host.docker.internal:${relay.port}` }, secureJsonData: { queryKey: key.key } }) })).status).toBe(200);
  createdDatasource = true;
  const datasource = { type: "bayoudb-datasource", uid };
  const queryVariable = (name, query, current, multi = false) => ({ name, type: "query", datasource, refresh: 2, sort: 1, query: { refId: name, ...query }, current, options: [], multi, includeAll: multi, allValue: null });
  const variables = [
    queryVariable("namespace", { queryType: "namespaces" }, { text: "default", value: namespaceId }),
    queryVariable("metric", { queryType: "metrics", namespaceId: "$namespace" }, { text: "template_metric", value: metric.value.definitionId }),
    queryVariable("region", { queryType: "label_values", namespaceId: "$namespace", definitionId: "$metric", label: "region" }, { text: ["All"], value: ["$__all"] }, true),
    queryVariable("platform", { queryType: "label_values", namespaceId: "$namespace", definitionId: "$metric", label: "platform", filters: [{ label: "region", op: "in", values: ["$region"] }] }, { text: "web", value: "web" }),
    { name: "factor", type: "constant", query: "100", current: { text: "100", value: "100" }, hide: 2 },
  ];
  const target = { refId: "A", namespaceId: "$namespace", definitionId: "$metric", sourceKind: "metric", timeMode: "range", aggregations: [{ kind: "sum", groupBy: ["region"] }], filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const dashboard = { id: null, uid, title: "Templating acceptance", schemaVersion: 42,
    time: { from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() }, templating: { list: variables }, panels: [
      { id: 1, title: "All regions", type: "stat", datasource, gridPos: { h: 6, w: 12, x: 0, y: 0 }, targets: [target] },
      { id: 2, title: "Repeated $region", type: "stat", datasource, repeat: "region", repeatDirection: "h", maxPerRow: 2, gridPos: { h: 6, w: 12, x: 0, y: 6 }, targets: [target] },
      { id: 3, title: "Formula", type: "stat", datasource, gridPos: { h: 6, w: 12, x: 12, y: 0 }, targets: [{ refId: "A", namespaceId: "$namespace", sourceKind: "inline_equation", timeMode: "range", equation: { expression: "A * $factor", name: "${region:text}", inputs: [{ slot: 0, definitionId: "$metric", version: 1, aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "region", op: "in", values: ["$region"] }] }] } }] },
    ] };
  expect((await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify({ overwrite: true, dashboard }) })).status).toBe(200);
  createdDashboard = true;
  console.log("Checking real Grafana variable refresh and repeated panels");
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  await page.route("**/public/plugins/bayoudb-datasource/module.js*", (route) => route.fulfill({ path: path.join(root, "apps/grafana-datasource/dist/module.js"), contentType: "application/javascript" }));
  const errors = [], requests = [], failures = [], results = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (request.method() === "POST" && request.url().includes("/bayou/api/query/v1")) requests.push(request.postDataJSON()); });
  page.on("response", async (response) => {
    if (!response.url().includes("/bayou/api/query/v1") || response.request().method() !== "POST") return;
    if (response.status() >= 400) failures.push(response.status());
    else {
      try { results.push({ request: response.request().postDataJSON(), body: await response.json() }); }
      catch { /* Navigating away can cancel an in-flight response. */ }
    }
  });
  await page.goto(`${origin}/login`);
  expect(await page.evaluate(async ({ user, password }) => (await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, password }) })).status, { user, password })).toBe(200);
  const url = `${origin}/d/${uid}/templating-acceptance`;
  await page.goto(url);
  await expect.poll(() => requests.some((request) => request.source?.aggregation?.kind === "sum" && request.filters?.[0]?.values.length === 2), { timeout: 30_000 }).toBe(true);
  for (const region of regions) await expect.poll(() => requests.some((request) => request.source?.aggregation?.kind === "sum" && JSON.stringify(request.filters?.[0]?.values) === JSON.stringify([region])), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => requests.some((request) => request.formulaAst), { timeout: 30_000 }).toBe(true);
  expect(failures).toEqual([]); expect(errors).toEqual([]);
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, "grafana-templating-dashboard.png") });
  requests.length = 0;
  await page.goto(`${url}?var-region=${encodeURIComponent(regions[0])}`);
  await expect.poll(() => requests.some((request) => request.groupBy?.includes("platform") && request.filters?.[0]?.values[0] === regions[0]), { timeout: 30_000 }).toBe(true);
  await page.goto(`${url}?editPanel=1`);
  await expect(page.getByTestId("bayou-metric-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Namespace", { exact: true })).toHaveValue("$namespace");
  await expect(page.getByLabel("Metric", { exact: true })).toHaveValue("$metric");
  await expect(page.getByRole("button", { name: "Remove Add filter value $region", exact: true })).toBeVisible();
  await page.getByTestId("bayou-metric-editor").screenshot({ path: path.join(evidence, "grafana-templating-editor.png") });
  await page.goto(`${url}?editview=variables&editIndex=3`);
  await expect(page.getByTestId("bayou-variable-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Query type", { exact: true })).toHaveValue("Label values");
  await page.getByTestId("bayou-variable-editor").screenshot({ path: path.join(evidence, "grafana-templating-variable.png") });
  // Edit through the custom editor, save the dashboard, and verify persistence.
  await page.getByRole("button", { name: "Remove Variable filter value $region", exact: true }).click();
  await page.getByLabel("Variable filter value", { exact: true }).fill("${region}");
  await page.getByLabel("Variable filter value", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Save dashboard", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Save(?: dashboard)?$/ }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Remove Variable filter value ${region}", exact: true })).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]); expect(failures).toEqual([]);
  const persisted = await (await grafana(`/api/dashboards/uid/${uid}`)).json();
  expect(persisted.dashboard.panels[0].targets[0]).toMatchObject(target);
  expect(persisted.dashboard.templating.list.find((variable) => variable.name === "platform").query.filters).toEqual([{ label: "region", op: "in", values: ["${region}"] }]);
  // Exercise the actual default-dashboard factory so the shipped example cannot
  // drift from the standalone templating fixture above.
  console.log("Checking the generated default demo dashboard");
  const demo = { ...buildDemoDashboard(namespaceId, metric.value.definitionId, uid), uid };
  expect((await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify({ overwrite: true, dashboard: demo }) })).status).toBe(200);
  requests.length = 0; results.length = 0;
  await page.goto(`${origin}/d/${uid}`);
  const filtered = (request) => request.filters?.some((filter) => filter.label === "platform" && filter.values.length === 2);
  await expect.poll(() => results.some(({ request, body }) => filtered(request) && request.timeMode === "range"
    && request.source?.aggregation?.kind === "count" && body.series[0]?.points[0]?.value === 2), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => results.some(({ request, body }) => filtered(request) && request.timeMode === "range"
    && request.source?.aggregation?.kind === "avg" && body.series[0]?.points[0]?.value === 15), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => requests.some((request) => filtered(request) && request.source?.aggregation?.kind === "avg"
    && request.groupBy?.[0] === "region" && request.bucketSeconds === 60 && !request.timeMode), { timeout: 30_000 }).toBe(true);
  await page.getByRole("heading", { name: "Logins by platform and region", exact: true }).scrollIntoViewIfNeeded();
  for (const region of regions) await expect.poll(() => requests.some((request) => filtered(request)
    && request.source?.aggregation?.kind === "avg" && request.groupBy?.[0] === "platform"
    && JSON.stringify(request.filters.find((filter) => filter.label === "region")?.values) === JSON.stringify([region])), { timeout: 30_000 }).toBe(true);
  await page.screenshot({ path: path.join(evidence, "grafana-demo-templating-all.png"), fullPage: true });
  requests.length = 0; results.length = 0;
  await page.goto(`${origin}/d/${uid}?var-region=${encodeURIComponent(regions[0])}&var-split=platform&var-granularity=5m`);
  await expect.poll(() => results.some(({ request, body }) => request.timeMode === "range" && request.source?.aggregation?.kind === "count"
    && request.filters?.some((filter) => filter.label === "platform" && JSON.stringify(filter.values) === '["web"]')
    && request.bucketSeconds === undefined && body.series[0]?.points[0]?.value === 1), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => requests.some((request) => request.source?.aggregation?.kind === "avg" && !request.timeMode
    && request.bucketSeconds === 300 && JSON.stringify(request.groupBy) === '["platform"]' && request.filters?.some((filter) => filter.label === "region" && filter.values[0] === regions[0])), { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("heading", { name: "Duration by platform", exact: true })).toBeVisible();
  expect(errors).toEqual([]); expect(failures).toEqual([]);
  await page.screenshot({ path: path.join(evidence, "grafana-demo-templating-filtered.png"), fullPage: true });
  await page.goto(`${origin}/d/${uid}?editPanel=1&var-granularity=5m`);
  await expect(page.getByTestId("bayou-metric-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Rollup", { exact: true })).toHaveValue("$granularity");
  const savedDemo = await (await grafana(`/api/dashboards/uid/${uid}`)).json();
  expect(savedDemo.dashboard.panels.find((panel) => panel.id === 1).targets[0].bucketSeconds).toBe("$granularity");
  expect(savedDemo.dashboard.refresh).toBe("30s");
  expect(errors).toEqual([]); expect(failures).toEqual([]);
  await writeFile(path.join(evidence, "grafana-templating.json"), JSON.stringify({ passed: true, grafana: "12.4.6", checks: ["chained queries", "default All", "comma literals", "repeated-panel scopes", "numeric formula", "URL selection", "template-preserving panel editor", "custom variable editor", "save and reload", "default dashboard stats", "default dashboard chained filters", "default dashboard grouping and repeats", "granularity selection and editor", "range stats independent of granularity"], errors, failures }, null, 2));
  console.log("Grafana templating acceptance passed");
} catch (error) {
  console.error(error);
  if (browser) { const page = browser.contexts()[0]?.pages()[0]; if (page) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, "grafana-templating-failure.png") }); console.error((await page.locator("body").innerText()).slice(-6000)); } }
  throw error;
} finally {
  await browser?.close();
  if (createdDashboard) await grafana(`/api/dashboards/uid/${uid}`, { method: "DELETE" });
  if (createdDatasource) await grafana(`/api/datasources/uid/${uid}`, { method: "DELETE" });
  relay?.stop(true);
  await fixture.stop();
}
