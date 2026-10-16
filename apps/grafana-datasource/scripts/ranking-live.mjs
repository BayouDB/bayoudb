/** From apps/web: bun --env-file ../../.env ../grafana-datasource/scripts/ranking-live.mjs */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "../../web/node_modules/@playwright/test/index.mjs";
import { FullStackFixture } from "../../web/integration/full-stack-fixture.ts";
const root = path.resolve(process.cwd(), "../..");
const origin = process.env.BAYOU_TEST_GRAFANA_URL ?? "http://127.0.0.1:3001";
const user = process.env.BAYOU_ADMIN_USERNAME ?? "admin", password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const uid = `ranking-${Date.now()}`;
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const grafana = (url, init = {}) => fetch(`${origin}${url}`, { ...init, headers: { authorization: auth, "content-type": "application/json", ...init.headers } });
console.log("Starting isolated ranking fixture");
const fixture = await FullStackFixture.start();
let relay, browser, createdDatasource = false, createdDashboard = false;
const evidence = path.join(root, "target/benchmark-results");
try {
  const cookie = await fixture.login();
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const key = await fixture.mutate(cookie, "/api/control/query-keys", { name: "Ranking acceptance" });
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
  const target = { refId: "A", namespaceId, definitionId: metric.value.definitionId, sourceKind: "metric", timeMode: "range", aggregations: [{ kind: "sum", groupBy: ["region"] }] };
  const formula = { refId: "A", namespaceId, sourceKind: "inline_equation", timeMode: "range", equation: { expression: "-A", inputs: [{ slot: 0, definitionId: metric.value.definitionId, version: 1, aggregation: { kind: "sum" }, groupBy: ["region"], filters: [] }] } };
  const dashboard = { id: null, uid, title: "Ranking acceptance", schemaVersion: 42,
    time: { from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() }, panels: [
      { id: 1, title: "Ranked regions", type: "stat", datasource, gridPos: { h: 6, w: 12, x: 0, y: 0 }, targets: [target] },
      { id: 2, title: "Ranked formula", type: "stat", datasource, gridPos: { h: 6, w: 12, x: 12, y: 0 }, targets: [formula] },
      { id: 3, title: "Ranked percentiles", type: "timeseries", datasource, gridPos: { h: 8, w: 24, x: 0, y: 6 }, targets: [{ ...target, timeMode: "series",
        aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"], ranking: { direction: "top", limit: 1, by: "range", percentile: 0.99 } }] }] },
    ] };
  expect((await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify({ overwrite: true, dashboard }) })).status).toBe(200);
  createdDashboard = true;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  await page.route("**/public/plugins/bayoudb-datasource/module.js*", route => route.fulfill({ path: path.join(root, "apps/grafana-datasource/dist/module.js"), contentType: "application/javascript" }));
  const errors = [], failures = [], results = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", async response => {
    if (!response.url().includes("/bayou/api/query/v1") || response.request().method() !== "POST") return;
    if (response.status() >= 400) failures.push(response.status());
    else try { results.push({ request: response.request().postDataJSON(), body: await response.json() }); } catch {}
  });
  await page.goto(`${origin}/login`);
  expect(await page.evaluate(async ({ user, password }) => (await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, password }) })).status, { user, password })).toBe(200);
  const url = `${origin}/d/${uid}/ranking-acceptance`;
  const choose = async (label, value) => {
    console.log(`Choosing ${label}: ${value}`);
    const field = page.getByLabel(label, { exact: true });
    await field.click(); await field.fill(value);
    if (label !== "Groups") await expect(page.getByText(value, { exact: true }).last()).toBeVisible();
    await field.press("Enter");
  };
  const save = async () => {
    await page.getByRole("button", { name: "Save dashboard", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: /^Save(?: dashboard)?$/ }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
  await page.goto(`${url}?editPanel=1`);
  await expect(page.getByTestId("bayou-metric-editor")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Edit sum", exact: true }).click();
  await choose("Limit groups", "Top");
  await choose("Groups", "1");
  await expect.poll(() => results.some(r => r.request.ranking?.limit === 1 && r.request.ranking.direction === "top" && r.body.series.length === 1 && r.body.series[0].labels.region === "eu"), { timeout: 30_000 }).toBe(true);
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, "grafana-ranking-editor.png") });
  const before = results.length;
  await choose("Groups", "0");
  await expect(page.getByRole("alert").filter({ hasText: "whole group count" })).toBeVisible();
  expect(results.slice(before).some(r => r.request.ranking?.limit === 0)).toBe(false);
  await choose("Groups", "1");
  await choose("Limit groups", "Bottom");
  await expect.poll(() => results.some(r => r.request.ranking?.direction === "bottom" && r.body.series.length === 1 && r.body.series[0].labels.region === "us,east"), { timeout: 30_000 }).toBe(true);
  await page.getByRole("button", { name: "Edit sum", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit sum", exact: true })).toContainText("Bottom 1");
  await save();
  await page.reload();
  await expect(page.getByRole("button", { name: "Edit sum", exact: true })).toContainText("Bottom 1", { timeout: 30_000 });
  const persisted = await (await grafana(`/api/dashboards/uid/${uid}`)).json();
  expect(persisted.dashboard.panels[0].targets[0].aggregations[0].ranking).toEqual({ direction: "bottom", limit: 1, by: "range" });
  await page.goto(`${url}?editPanel=2`);
  await expect(page.getByLabel("Formula", { exact: true })).toBeVisible({ timeout: 30_000 });
  await choose("Limit groups", "Top");
  await choose("Groups", "1");
  await expect.poll(() => results.some(r => r.request.formulaAst && r.request.ranking?.limit === 1 && r.body.series[0]?.labels.region === "us,east"), { timeout: 30_000 }).toBe(true);
  await page.screenshot({ path: path.join(evidence, "grafana-ranking-formula.png") });
  await save();
  await page.reload();
  await expect(page.getByLabel("Limit groups", { exact: true })).toHaveValue("Top", { timeout: 30_000 });
  await expect(page.getByLabel("Groups", { exact: true })).toHaveValue("1");
  await page.goto(`${url}?editPanel=3`);
  await expect(page.getByRole("button", { name: "Edit percentiles", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Edit percentiles", exact: true }).click();
  for (const basis of ["Peak", "Latest", "Entire range"]) {
    await choose("Rank by", basis);
    const by = basis === "Entire range" ? "range" : basis.toLowerCase();
    await expect.poll(() => results.some(r => r.request.ranking?.by === by && r.request.ranking.percentile === 0.99 && r.body.series.length === 2), { timeout: 30_000 }).toBe(true);
  }
  await choose("Rank percentile", "p50");
  await expect.poll(() => results.some(r => r.request.ranking?.percentile === 0.5 && r.body.series.length === 2 && r.body.series.every(s => s.labels.region === "eu")), { timeout: 30_000 }).toBe(true);
  await page.screenshot({ path: path.join(evidence, "grafana-ranking-percentiles.png") });
  await page.getByRole("button", { name: "Edit percentiles", exact: true }).click();
  await save();
  await page.reload();
  await expect(page.getByRole("button", { name: "Edit percentiles", exact: true })).toContainText("Top 1 by p50", { timeout: 30_000 });
  expect(errors).toEqual([]); expect(failures).toEqual([]);
  await writeFile(path.join(evidence, "grafana-ranking.json"), JSON.stringify({ passed: true, checks: ["Top and Bottom", "custom count", "invalid count", "selected group values", "chip summary", "formula auto-run", "series ranking modes", "percentile selection", "save and reload"], errors, failures }, null, 2));
  console.log("Grafana ranking acceptance passed");
} catch (error) {
  if (browser) { const page = browser.contexts()[0]?.pages()[0]; if (page) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, "grafana-ranking-failure.png") }); console.error((await page.locator("body").innerText()).slice(-5000)); } }
  throw error;
} finally {
  await browser?.close();
  if (createdDashboard) await grafana(`/api/dashboards/uid/${uid}`, { method: "DELETE" });
  if (createdDatasource) await grafana(`/api/datasources/uid/${uid}`, { method: "DELETE" });
  relay?.stop(true);
  await fixture.stop();
}
