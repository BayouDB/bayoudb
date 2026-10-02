/** Run against the shared databases and an already-running Grafana; leaves only evidence files. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { FullStackFixture } from "../integration/full-stack-fixture";
import type { BayouQuery } from "../../grafana-datasource/src/types";
import { buildEquationApiRequest } from "../../grafana-datasource/src/equation";

const root = path.resolve(process.cwd(), "../..");
const origin = process.env.BAYOU_TEST_GRAFANA_URL ?? "http://127.0.0.1:3001";
const user = process.env.BAYOU_ADMIN_USERNAME ?? "admin";
const password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const uid = `equation-test-${Date.now()}`;
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const grafana = (url: string, init: RequestInit = {}) => fetch(`${origin}${url}`, { ...init, headers: { authorization: auth, "content-type": "application/json", ...init.headers } });
const fixture = await FullStackFixture.start();
let relay: ReturnType<typeof Bun.serve> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let createdDatasource = false;
let createdDashboard = false;
try {
  const cookie = await fixture.login();
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const key = await fixture.mutate<{ key: string }>(cookie, "/api/control/query-keys", { name: "Chart equation acceptance" });
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Equation fixture", selectors: [{ path: "fixture", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" },
  });
  const metric = (name: string, seconds: number, description: string) => fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
    namespaceId, name, description, enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "value", filterExpression: null, valueType: "numeric", rowSource: { kind: "event" }, granularitySeconds: seconds,
    labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" },
  });
  const errorDescription = "Failed checkout attempts across all regions and payment providers. Includes payment declines, validation failures, and unexpected service errors. Excludes abandoned carts and synthetic traffic. Use alongside total checkouts to monitor payment reliability.";
  const errors = await metric("checkout_errors", 30, errorDescription);
  const total = await metric("checkout_total", 60, "Total checkout attempts across all regions, including successful and failed payments.");
  const rows = [
    [errors.value.metricId, "00:00:00", 30, 1, "us", 2], [errors.value.metricId, "00:00:30", 30, 2, "us", 3],
    [errors.value.metricId, "00:00:00", 30, 3, "eu", 1], [errors.value.metricId, "00:00:00", 30, 4, "ap", 7],
    [total.value.metricId, "00:00:00", 60, 5, "us", 20], [total.value.metricId, "00:00:00", 60, 6, "eu", 0],
  ];
  await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES ${rows.map(([id, time, width, hash, region, value]) => `('default','${id}','2026-01-01 ${time}','2026-01-01 ${time}',${width},${hash},map('region','${region}'),${value})`).join(",")}`, fixture.clickhouseDatabase);
  // Only the query surface is relayed: Grafana's container cannot reach the fixture's loopback listener.
  relay = Bun.serve({ hostname: "0.0.0.0", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/query/v1")) return new Response(null, { status: 404 });
    return fetch(`${fixture.controlOrigin}${url.pathname}${url.search}`, {
      method: request.method, headers: request.headers, body: request.method === "GET" ? undefined : await request.arrayBuffer(),
    });
  } });
  const provisioned = await grafana("/api/datasources", { method: "POST", body: JSON.stringify({
    uid, name: uid, type: "bayoudb-datasource", access: "proxy", jsonData: { apiUrl: `http://host.docker.internal:${relay.port}` }, secureJsonData: { queryKey: key.key },
  }) });
  if (!provisioned.ok) throw new Error(`Datasource provisioning: ${provisioned.status} ${await provisioned.text()}`);
  createdDatasource = true;
  const from = new Date("2026-01-01T00:00:00Z");
  const to = new Date("2026-01-01T00:02:00Z");
  const target: BayouQuery = { refId: "A", namespaceId, sourceKind: "inline_equation", equation: {
    expression: "A / B * 100", name: "Error rate", groupBy: ["region"], inputs: [
      { slot: 0, definitionId: errors.value.definitionId, version: 1, aggregation: { kind: "sum" }, filters: [] },
      { slot: 1, definitionId: total.value.definitionId, version: 1, aggregation: { kind: "sum" }, filters: [] },
    ],
  } };
  const request = buildEquationApiRequest(target, from, to);
  const query = (body: unknown) => grafana(`/api/datasources/proxy/uid/${uid}/bayou/api/query/v1/equation`, { method: "POST", body: JSON.stringify(body) });
  const response = await query(request);
  const result = await response.json();
  if (!response.ok) throw new Error(`Equation query: ${response.status} ${JSON.stringify(result)}`);
  expect(result.bucketSeconds).toBe(60);
  expect(result.series).toEqual([{ labels: { region: "us" }, points: [{ bucket: "2026-01-01T00:00:00.000Z", value: 25 }] }]);
  const noMatch = await query({ ...request, inputs: request.inputs.map((input) => input.slot === 1 ? { ...input, filters: [{ label: "region", op: "in", values: ["missing"] }] } : input) });
  expect(noMatch.status).toBe(200);
  expect((await noMatch.json()).series).toEqual([]);
  const wrongNamespace = await fixture.mutate<{ id: string }>(cookie, "/api/control/namespaces", { name: "Other chart namespace" });
  expect((await query({ ...request, namespaceId: wrongNamespace.id })).status).toBe(404);
  expect((await query({ ...request, bucketSeconds: 45 })).status).toBe(400);

  const dashboard = (savedTarget: BayouQuery) => ({ overwrite: true, dashboard: {
    id: null, uid, title: "Chart equation acceptance", schemaVersion: 42, time: { from: from.toISOString(), to: to.toISOString() },
    panels: [{ id: 1, title: "Checkout error percentage", type: "timeseries", datasource: { type: "bayoudb-datasource", uid },
      gridPos: { h: 9, w: 24, x: 0, y: 0 }, targets: [savedTarget] }],
  } });
  const initial: BayouQuery = { refId: "A", namespaceId, sourceKind: "metric", definitionId: errors.value.definitionId, version: { mode: "current" }, aggregations: [{ kind: "sum" }] };
  const saved = await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify(dashboard(initial)) });
  if (!saved.ok) throw new Error(`Dashboard provisioning: ${saved.status}`);
  createdDashboard = true;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1900 } });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/login`);
  const login = await page.evaluate(async ({ user, password }) => (await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, password }) })).status, { user, password });
  expect(login).toBe(200);
  const editUrl = `${origin}/d/${uid}/chart-equation-acceptance?orgId=1&editPanel=1`;
  await page.goto(editUrl);
  await page.getByRole("button", { name: "Formula", exact: true }).waitFor({ timeout: 30_000 });
  const evidence = path.join(root, "target/benchmark-results");
  await mkdir(evidence, { recursive: true });
  // Exercise the catalog editor before switching to a panel-local equation.
  await page.getByRole("button", { name: "Browse the catalog with full descriptions", exact: true }).click();
  const descriptionPreview = page.getByText(errorDescription, { exact: true });
  await expect(descriptionPreview).toBeVisible();
  expect(await descriptionPreview.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await descriptionPreview.hover();
  await expect(page.getByRole("tooltip")).toHaveText(errorDescription);
  await page.screenshot({ path: path.join(evidence, "grafana-metric-catalog.png"), clip: { x: 260, y: 0, width: 1180, height: 470 } });
  const catalogSearch = page.getByPlaceholder("Search definitions by name or description");
  await catalogSearch.fill("payment reliability");
  await expect(page.getByText("1 of 2 definitions in default", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /checkout_errors/ }).focus();
  await expect(page.getByRole("tooltip")).toHaveText(errorDescription);
  await page.getByRole("button", { name: /checkout_errors/ }).click();
  await expect(page.getByLabel("Version", { exact: true })).not.toBeVisible();
  const advancedMetric = page.getByTestId("bayou-metric-advanced").locator("summary");
  await advancedMetric.click();
  await page.getByLabel("Version", { exact: true }).click();
  await page.getByText("Version 1", { exact: true }).click();
  await advancedMetric.click();
  await expect(advancedMetric).toContainText("pinned to v1");
  await expect(page.getByLabel("Version", { exact: true })).not.toBeVisible();
  await advancedMetric.click();
  await page.getByLabel("Version", { exact: true }).click();
  await page.getByText("Current · v1", { exact: true }).click();
  await advancedMetric.click();
  await expect(advancedMetric).toHaveText("Advanced");
  await page.getByLabel("Add function", { exact: true }).click();
  await page.getByText("max()", { exact: true }).click();
  await page.getByRole("button", { name: "Edit sum", exact: true }).click();
  await page.getByRole("button", { name: "Group sum by region", exact: true }).click();
  await page.getByRole("button", { name: "Edit sum", exact: true }).click();
  await page.getByRole("button", { name: "+ filter", exact: true }).click();
  await expect(page.getByLabel("Add filter value", { exact: true })).toBeEnabled();
  await page.getByLabel("Add filter value", { exact: true }).fill("u");
  await page.getByText("us", { exact: true }).click();
  await page.getByTestId("bayou-metric-editor").screenshot({ path: path.join(evidence, "grafana-metric-editor.png") });
  await page.getByRole("button", { name: "Remove region filter", exact: true }).click();
  await page.getByRole("button", { name: "Remove max", exact: true }).click();
  await page.getByRole("button", { name: "Formula", exact: true }).click();
  await expect(page.getByLabel("Formula", { exact: true })).toHaveValue("A / B * 100");
  await page.getByLabel("B metric", { exact: true }).click();
  await page.getByText("checkout_total", { exact: true }).click();
  await expect(page.getByLabel("A version", { exact: true })).not.toBeVisible();
  const advancedEquation = page.getByTestId("bayou-equation-advanced").locator("summary");
  await advancedEquation.click();
  await expect(page.getByLabel("A version", { exact: true })).toBeVisible();
  await expect(page.getByLabel("B version", { exact: true })).toBeVisible();
  await advancedEquation.click();
  await expect(page.getByLabel("A version", { exact: true })).not.toBeVisible();
  await page.getByRole("button", { name: "region", exact: true }).click();
  await page.getByRole("textbox", { name: "Legend", exact: true }).fill("Error rate");
  const applied = page.waitForResponse((response) => response.url().endsWith("/equation") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Apply equation", exact: true }).click();
  const appliedResponse = await applied;
  expect(appliedResponse.status()).toBe(200);
  expect((await appliedResponse.json()).series).toEqual(result.series);
  await page.getByText("Error rate region=us", { exact: true }).waitFor({ timeout: 30_000 });
  await page.getByRole("button", { name: "+ Filter A", exact: true }).click();
  await expect(page.getByLabel("A filter value", { exact: true })).toBeEnabled();
  await page.getByLabel("A filter value", { exact: true }).fill("u");
  await page.getByText("us", { exact: true }).click();
  await page.getByRole("button", { name: "+ Filter B", exact: true }).click();
  await expect(page.getByLabel("B filter value", { exact: true })).toBeEnabled();
  await page.getByLabel("B filter value", { exact: true }).click();
  await expect(page.getByText("eu", { exact: true })).toBeVisible();
  await expect(page.getByText("ap", { exact: true })).toHaveCount(0); // A has ap; B does not.
  await page.getByLabel("B filter value", { exact: true }).press("Escape");
  await page.getByRole("button", { name: "Remove B filter 1", exact: true }).click();
  const filtered = page.waitForResponse((response) => response.url().endsWith("/equation") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Apply equation", exact: true }).click();
  expect((await (await filtered).json()).series).toEqual(result.series);
  await page.getByLabel("Formula", { exact: true }).fill("A /");
  await expect(page.getByRole("button", { name: "Apply equation", exact: true })).toBeDisabled();
  await page.getByLabel("Formula", { exact: true }).fill("A / B * 100");
  await page.getByRole("button", { name: "Formula", exact: true }).scrollIntoViewIfNeeded();
  await page.getByTestId("bayou-equation-editor").screenshot({ path: path.join(evidence, "grafana-chart-equation-editor.png") });
  await page.screenshot({ path: path.join(evidence, "grafana-chart-equation.png"), fullPage: true });
  expect(pageErrors).toEqual([]);
  // Save the actual editor state through Grafana, then reload it.
  await page.getByRole("button", { name: "Save dashboard", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Save(?: dashboard)?$/ }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const persisted = await (await grafana(`/api/dashboards/uid/${uid}`)).json() as { dashboard: { panels: Array<{ targets: BayouQuery[] }> } };
  expect(persisted.dashboard.panels[0]!.targets[0]!.equation).toEqual({ ...target.equation!, inputs: target.equation!.inputs.map((input) =>
    input.slot === 0 ? { ...input, filters: [{ label: "region", op: "in", values: ["us"] }] } : input) });
  await page.reload();
  await expect(page.getByLabel("Formula", { exact: true })).toHaveValue("A / B * 100", { timeout: 30_000 });
  await page.getByText("Error rate region=us", { exact: true }).waitFor({ timeout: 30_000 });
  await expect(page.getByLabel("A filter value", { exact: true })).toBeEnabled();
  await page.getByLabel("A filter value", { exact: true }).click();
  await expect(page.getByText("ap", { exact: true })).toBeVisible(); // Restored row discovers unselected values.
  await page.getByLabel("A filter value", { exact: true }).press("Escape");
  await writeFile(path.join(evidence, "grafana-chart-equation.json"), JSON.stringify({ passed: true, numericResult: result.series, checked: ["LCM 30s/60s", "ratio of sums", "shared labels", "missing input gaps", "division by zero gaps", "per-input filter autocomplete", "restored filter discovery", "metric editor functions and filters", "collapsed advanced version controls", "namespace isolation", "incompatible interval", "editor authoring", "invalid formula", "dashboard reload"] }, null, 2));
  console.log("Grafana chart equation acceptance passed; evidence in target/benchmark-results/grafana-chart-equation.{png,json}");
} finally {
  await browser?.close();
  if (createdDashboard) await grafana(`/api/dashboards/uid/${uid}`, { method: "DELETE" });
  if (createdDatasource) await grafana(`/api/datasources/uid/${uid}`, { method: "DELETE" });
  relay?.stop(true);
  await fixture.stop();
}
