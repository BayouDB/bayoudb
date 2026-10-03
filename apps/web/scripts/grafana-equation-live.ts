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
    expression: "A / B * 100", name: "Error rate", inputs: [
      { slot: 0, definitionId: errors.value.definitionId, version: 1, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] },
      { slot: 1, definitionId: total.value.definitionId, version: 1, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] },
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

  const dashboard = (savedTarget: BayouQuery, visualization = "timeseries") => ({ overwrite: true, dashboard: {
    id: null, uid, title: "Chart equation acceptance", schemaVersion: 42, time: { from: from.toISOString(), to: to.toISOString() },
    panels: [{ id: 1, title: "Checkout error percentage", type: visualization, datasource: { type: "bayoudb-datasource", uid },
      gridPos: { h: 9, w: 24, x: 0, y: 0 }, targets: [savedTarget] }],
  } });
  const initial: BayouQuery = { refId: "A", namespaceId, sourceKind: "metric", definitionId: errors.value.definitionId, version: { mode: "current" }, aggregations: [{ kind: "sum" }] };
  const saved = await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify(dashboard(initial)) });
  if (!saved.ok) throw new Error(`Dashboard provisioning: ${saved.status}`);
  createdDashboard = true;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1900 } });
  // Exercise the just-built bundle even when this long-running local Grafana
  // has cached an older plugin version. All API calls still use its real proxy.
  await page.route("**/public/plugins/bayoudb-datasource/module.js*", (route) => route.fulfill({
    path: path.join(root, "apps/grafana-datasource/dist/module.js"), contentType: "application/javascript",
  }));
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
  await page.getByRole("button", { name: "Group B by region", exact: true }).click();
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
  // A zero broadcast denominator leaves gaps for every base group.
  const zeroTotal = await query({ ...request, inputs: request.inputs.map((input) => input.slot === 1
    ? { ...input, groupBy: [], filters: [{ label: "region", op: "in", values: ["eu"] }] } : input) });
  expect(zeroTotal.status).toBe(200);
  expect((await zeroTotal.json()).series).toEqual([]);

  const users = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
    namespaceId, name: "unique_users", description: "Users may use multiple platforms", enabled: true,
    descriptors: [{ descriptorId: descriptor.value.descriptorId }], valueExpression: "user", filterExpression: null,
    valueType: "string", rowSource: { kind: "event" }, granularitySeconds: 60,
    labels: ["region", "platform"].map((name) => ({ name, path: name, source: "event" })), timestampSource: { kind: "wallClock" },
  });
  const populations = [
    { region: "US", ids: [1, 2, 3], mobile: [1] },
    { region: "CA", ids: [4, 5], mobile: [4] },
    { region: "EU", ids: [6, 7, 8, 9, 10], mobile: [6, 7] },
  ];
  const userRows = populations.flatMap(({ region, ids, mobile }, index) => [
    ...ids.map((id) => ["00:00:00", index * 2 + 1, region, "web", id]),
    ...mobile.map((id) => ["00:00:00", index * 2 + 2, region, "ios", id]),
  ]);
  userRows.push(["00:00:00", 1, "US", "web", 1], ["00:01:00", 1, "US", "web", 11], ["00:01:00", 6, "EU", "ios", 12]);
  await fixture.clickhouse(`INSERT INTO metrics_ingest_strings (tenant_id, metric_id, bucket_ts, granularity_s, label_hash, labels, value) VALUES ${userRows.map(([time, hash, region, platform, id]) =>
    `('default','${users.value.metricId}','2026-01-01 ${time}',60,${hash},map('region','${region}','platform','${platform}'),'user-${id}')`).join(",")}`, fixture.clickhouseDatabase);
  const populationTarget: BayouQuery = { refId: "A", namespaceId, sourceKind: "inline_equation", equation: {
    expression: "A / B * 100", name: "Population %", inputs: [0, 1].map((slot) => ({ slot,
      definitionId: users.value.definitionId, version: 1, aggregation: { kind: "approx_distinct" }, filters: [], groupBy: slot === 0 ? ["region"] : [] })),
  } };
  const populationRequest = buildEquationApiRequest(populationTarget, from, to);
  const populationResponse = await query(populationRequest);
  expect(populationResponse.status).toBe(200);
  const populationResult = await populationResponse.json();
  const at = (series: Array<{ labels: Record<string, string>; points: Array<{ bucket: string; value: number }> }>, labels: Record<string, string>, minute = "00") =>
    series.find((item) => Object.entries(labels).every(([key, value]) => item.labels[key] === value))?.points.find((point) => point.bucket === `2026-01-01T00:${minute}:00.000Z`)?.value;
  expect(populationResult.series).toHaveLength(3);
  expect(at(populationResult.series, { region: "US" })).toBe(30);
  expect(at(populationResult.series, { region: "CA" })).toBe(20);
  expect(at(populationResult.series, { region: "EU" })).toBe(50);
  expect(at(populationResult.series, { region: "US" }, "01")).toBe(50);
  expect(at(populationResult.series, { region: "EU" }, "01")).toBe(50);
  expect(at(populationResult.series, { region: "CA" }, "01")).toBeUndefined();

  const withinRegion = { ...populationRequest, inputs: populationRequest.inputs.map((input) => ({ ...input,
    groupBy: input.slot === 0 ? ["region", "platform"] : ["region"] })) };
  const partialResponse = await query(withinRegion);
  expect(partialResponse.status).toBe(200);
  const partialResult = await partialResponse.json();
  expect(partialResult.series).toHaveLength(6);
  expect(at(partialResult.series, { region: "US", platform: "ios" })).toBeCloseTo(100 / 3);
  expect(at(partialResult.series, { region: "US", platform: "web" })).toBe(100);
  expect(at(partialResult.series, { region: "CA", platform: "ios" })).toBe(50);
  expect(at(partialResult.series, { region: "EU", platform: "ios" })).toBe(40);

  const onlyUs = await query({ ...populationRequest, inputs: populationRequest.inputs.map((input) => input.slot === 0
    ? { ...input, filters: [{ label: "region", op: "in", values: ["US"] }] } : input) });
  expect(onlyUs.status).toBe(200);
  const onlyUsResult = await onlyUs.json();
  expect(onlyUsResult.series).toHaveLength(1);
  expect(at(onlyUsResult.series, { region: "US" })).toBe(30); // B still counts the entire population.
  const missingTotal = await query({ ...populationRequest, inputs: populationRequest.inputs.map((input) => input.slot === 1
    ? { ...input, filters: [{ label: "region", op: "in", values: ["missing"] }] } : input) });
  expect(missingTotal.status).toBe(200);
  expect((await missingTotal.json()).series).toEqual([]);
  expect((await query({ ...populationRequest, inputs: populationRequest.inputs.map((input) => input.slot === 1
    ? { ...input, groupBy: ["platform"] } : input) })).status).toBe(400);

  // Exercise global -> partial -> global in the real editor, then save/reload the total.
  const savedPopulation = await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify(dashboard(populationTarget)) });
  expect(savedPopulation.ok).toBe(true);
  await page.reload();
  await expect(page.getByRole("button", { name: "B total", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
  await page.getByText("Population % region=US", { exact: true }).waitFor({ timeout: 30_000 });
  await page.getByRole("button", { name: "Group A by platform", exact: true }).click();
  await page.getByRole("button", { name: "Group B by region", exact: true }).click();
  const partialApplied = page.waitForResponse((response) => response.url().endsWith("/equation") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Apply equation", exact: true }).click();
  expect((await (await partialApplied).json()).series).toEqual(partialResult.series);
  await page.getByRole("button", { name: "B total", exact: true }).click();
  await page.getByRole("button", { name: "Ungroup A by platform", exact: true }).click();
  const totalApplied = page.waitForResponse((response) => response.url().endsWith("/equation") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Apply equation", exact: true }).click();
  expect((await (await totalApplied).json()).series).toEqual(populationResult.series);
  await page.getByRole("button", { name: "Save dashboard", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Save(?: dashboard)?$/ }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const restoredPopulation = await (await grafana(`/api/dashboards/uid/${uid}`)).json();
  expect(restoredPopulation.dashboard.panels[0].targets[0].equation).toEqual(populationTarget.equation);
  await page.reload();
  await expect(page.getByRole("button", { name: "B total", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
  await page.getByText("Population % region=US", { exact: true }).waitFor({ timeout: 30_000 });
  await page.getByTestId("bayou-equation-editor").screenshot({ path: path.join(evidence, "grafana-population-share-editor.png") });

  // Real Grafana Stat panels: select range mode, render the range population,
  // then save/reload the target. Bucket populations are 10 and 2; the range is 12.
  const statTarget: BayouQuery = { refId: "A", namespaceId, sourceKind: "metric", definitionId: users.value.definitionId,
    aggregations: [{ kind: "approx_distinct" }] };
  expect((await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify(dashboard(statTarget, "stat")) })).ok).toBe(true);
  await page.reload();
  await page.getByLabel("Rollup", { exact: true }).click();
  const statApplied = page.waitForResponse((response) => response.url().endsWith("/api/query/v1") && response.request().method() === "POST" && response.request().postDataJSON().timeMode === "range");
  await page.getByText("Entire range (stat)", { exact: true }).click();
  expect((await (await statApplied).json()).series[0].points).toEqual([{ bucket: from.toISOString(), value: 12 }]);
  await expect(page.getByText("12", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save dashboard", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Save(?: dashboard)?$/ }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const savedStat = await (await grafana(`/api/dashboards/uid/${uid}`)).json();
  expect(savedStat.dashboard.panels[0].targets[0].timeMode).toBe("range");
  expect(savedStat.dashboard.panels[0].targets[0].bucketSeconds).toBeUndefined();
  await page.reload();
  await expect(page.getByText("12", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: path.join(evidence, "grafana-range-stat.png"), fullPage: true });

  const formulaStat: BayouQuery = { ...populationTarget, equation: { ...populationTarget.equation!,
    inputs: populationTarget.equation!.inputs.map((input) => ({ ...input, groupBy: [] })) } };
  expect((await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify(dashboard(formulaStat, "stat")) })).ok).toBe(true);
  await page.reload();
  await page.getByLabel("Interval", { exact: true }).click();
  await page.getByText("Entire range (stat)", { exact: true }).click();
  const formulaStatApplied = page.waitForResponse((response) => response.url().endsWith("/equation") && response.request().method() === "POST" && response.request().postDataJSON().timeMode === "range");
  await page.getByRole("button", { name: "Apply equation", exact: true }).click();
  const formulaStatResult = await (await formulaStatApplied).json();
  expect(formulaStatResult.bucketSeconds).toBeUndefined();
  expect(formulaStatResult.series[0].points).toEqual([{ bucket: from.toISOString(), value: 100 }]);
  await expect(page.getByText("100", { exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(evidence, "grafana-range-formula-stat.png"), fullPage: true });
  expect(pageErrors).toEqual([]);
  await writeFile(path.join(evidence, "grafana-chart-equation.json"), JSON.stringify({ passed: true, numericResult: result.series, populationResult: populationResult.series,
    checked: ["LCM 30s/60s", "ratio of sums", "per-input grouping", "global and partial distinct-user totals", "overlapping platform users", "bucket-local population", "input-local filters", "missing input gaps", "division by zero gaps", "per-input filter autocomplete", "restored filter discovery", "metric editor functions and filters", "collapsed advanced version controls", "namespace isolation", "incompatible interval", "editor authoring", "invalid formula", "global/partial editor controls", "dashboard reload", "metric and formula range Stat panels", "range mode save/reload"] }, null, 2));
  console.log("Grafana chart equation acceptance passed; evidence in target/benchmark-results/grafana-chart-equation.{png,json}");
} finally {
  await browser?.close();
  if (createdDashboard) await grafana(`/api/dashboards/uid/${uid}`, { method: "DELETE" });
  if (createdDatasource) await grafana(`/api/datasources/uid/${uid}`, { method: "DELETE" });
  relay?.stop(true);
  await fixture.stop();
}
