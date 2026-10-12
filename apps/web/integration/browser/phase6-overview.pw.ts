import { expect, test } from "@playwright/test";
import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";
import type { IngestOverview } from "../../lib/clickhouse/overview-types";

// Keep the existing acceptance phase; it now verifies the operational console.
test.skip(process.env.BAYOU_ACCEPTANCE_PHASE !== "6", "Overview acceptance runs in phase 6");
let fixture: FullStackFixture;
let cookie: string;
let namespaceId: string;
let metricId: string;
let definitionId: string;
let key: string;
async function ingest(body: unknown) {
  const response = await fetch(`${fixture.engineOrigin}/ingest`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
}
async function overview(auth = cookie): Promise<IngestOverview> {
  const response = await fetch(`${fixture.controlOrigin}/api/control/overview`, { headers: { cookie: auth } });
  expect(response.status).toBe(200);
  return response.json();
}
test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  cookie = await fixture.login();
  namespaceId = await fixture.defaultNamespaceId(cookie);
  const producer = await fixture.mutate<{ value: { apiKey: string } }>(cookie, "/api/control/ingestion-keys", { name: "Overview producer" });
  key = producer.value.apiKey;
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());
  // Traffic exists before either descriptors or metrics do.
  await ingest([{ amount: 1 }, false]);
  await expect.poll(async () => (await overview()).traffic?.received).toBe(2);
  const before = await overview();
  expect(before.traffic).toMatchObject({ received: 2, accepted: 1, rejected: 1, unmatched: 1 });
  expect(before.metrics).toEqual([]);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Overview events", selectors: [{ path: "kind", expected: { type: "string", value: "overview" } }], timestampSource: { kind: "wallClock" },
  });
  const metric = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
    namespaceId, name: "overview_amount", enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "amount", filterExpression: null, valueType: "numeric", granularitySeconds: 30,
    rowSource: { kind: "event" }, labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" },
  });
  metricId = metric.value.metricId; definitionId = metric.value.definitionId;
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());
  await ingest([{ kind: "overview", amount: 10, region: "us" }, { kind: "overview", amount: 20, region: "eu" }]);
  await expect.poll(async () => (await overview()).metrics[0]?.evaluated).toBe(2);
});
test.afterAll(async () => { await fixture?.stop(); });

test("overview shows traffic before extraction and each metric's collection statistics", async ({ page }, testInfo) => {
  const data = await overview();
  expect(data.window).toBe("hour");
  expect(Date.parse(data.to) - Date.parse(data.from)).toBe(3600_000);
  expect(data.traffic).toMatchObject({ received: 4, accepted: 3, rejected: 1, unmatched: 1 });
  expect(data.metrics[0]).toMatchObject({ metricId, evaluated: 2, observations: 2, series: 2, emitted: 2 });
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Ingest overview")).toContainText("Incoming events");
  await expect(page.getByRole("link", { name: "Query", exact: true })).toHaveCount(0);
  const panel = page.getByLabel("Ingest overview");
  await expect(panel.getByRole("button", { name: "Hourly", exact: true })).toHaveAttribute("aria-pressed", "true");
  const dailyResponse = page.waitForResponse(response => response.url().includes("/api/control/overview?window=day") && response.status() === 200);
  await panel.getByRole("button", { name: "Daily", exact: true }).click();
  const daily = await (await dailyResponse).json() as IngestOverview;
  expect(daily.window).toBe("day");
  expect(Date.parse(daily.to) - Date.parse(daily.from)).toBe(86400_000);
  expect(daily.metrics[0]).toMatchObject({ observations: 2, series: 2 });
  await expect(panel).toContainText("24h average");
  await panel.getByRole("button", { name: "Hourly", exact: true }).click();
  await expect(panel).toContainText("1h average");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: testInfo.outputPath("ingest-overview.png"), fullPage: true });
  await testInfo.attach("Namespace overview", { path: testInfo.outputPath("ingest-overview.png"), contentType: "image/png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("link", { name: "New descriptor", exact: true })).not.toBeVisible();
  const createMetric = await page.getByRole("link", { name: "New metric", exact: true }).boundingBox();
  expect(createMetric).not.toBeNull();
  expect(createMetric!.x + createMetric!.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("ingest-overview-mobile.png"), fullPage: true });
  await testInfo.attach("Namespace overview on mobile", { path: testInfo.outputPath("ingest-overview-mobile.png"), contentType: "image/png" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByRole("link", { name: "overview_amount", exact: true })).toHaveCount(0);
  await panel.getByRole("link", { name: "default", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`namespace=${namespaceId}`));
  await expect(panel.getByRole("table", { name: /Metric ingest statistics/ })).toContainText("overview_amount");
  const namespaceSummary = panel.getByRole("region", { name: "Namespace activity" });
  await expect(namespaceSummary).toContainText("Stored observations");
  await expect(namespaceSummary).toContainText("Metric evaluations");
  await expect(namespaceSummary).toContainText("1 with data");
  await page.screenshot({ path: testInfo.outputPath("namespace-metrics.png"), fullPage: true });
  await testInfo.attach("Namespace metric statistics", { path: testInfo.outputPath("namespace-metrics.png"), contentType: "image/png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(namespaceSummary).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("namespace-metrics-mobile.png"), fullPage: true });
  await testInfo.attach("Namespace metric statistics on mobile", { path: testInfo.outputPath("namespace-metrics-mobile.png"), contentType: "image/png" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await expect(panel.getByRole("table", { name: /Metric ingest statistics/ })).toContainText("overview_amount");
  await page.goBack();
  await expect(panel.getByRole("table", { name: "Namespace ingest summaries" })).toBeVisible();
  await panel.getByRole("link", { name: "default", exact: true }).click();
  await page.getByRole("link", { name: "overview_amount", exact: true }).click();
  const definitionTab = page.getByRole("tab", { name: "Definition", exact: true });
  const activityTab = page.getByRole("tab", { name: "Activity", exact: true });
  await expect(definitionTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("How this metric extracts data")).toBeVisible();
  await expect(page.getByLabel("Extract a value")).toContainText("amount");
  await expect(page.getByRole("table", { name: "Label sources" })).toContainText("Eventregion");
  await expect(page.getByLabel("Metric ingest statistics")).not.toBeVisible();
  await page.getByRole("button", { name: "Timing details" }).click();
  await expect(page.getByText("Event time is when the event arrives.")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("metric-definition.png"), fullPage: true });
  await testInfo.attach("Metric definition", { path: testInfo.outputPath("metric-definition.png"), contentType: "image/png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel("How this metric extracts data")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("metric-definition-mobile.png"), fullPage: true });
  await testInfo.attach("Metric definition on mobile", { path: testInfo.outputPath("metric-definition-mobile.png"), contentType: "image/png" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await definitionTab.focus();
  await definitionTab.press("ArrowRight");
  await expect(activityTab).toBeFocused();
  await activityTab.press("Enter");
  await expect(activityTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Metric ingest statistics")).toContainText("Active series");
  await expect(page.getByLabel("Metric ingest statistics")).toContainText("Events evaluated");
  await page.getByLabel("Metric ingest statistics").getByRole("button", { name: "Daily", exact: true }).click();
  await expect(page.getByLabel("Metric ingest statistics")).toContainText("24h average");
  await page.screenshot({ path: testInfo.outputPath("metric-overview.png"), fullPage: true });
  const response = await page.goto(`${fixture.controlOrigin}/query`);
  expect(response?.status()).toBe(404);
  // Removing console query UI does not remove the external query contract.
  const query = await fixture.request<{ series: unknown[] }>(cookie, "POST", "/api/query/v1", {
    namespaceId, source: { kind: "metric", definitionId, version: { mode: "current" }, aggregation: { kind: "sum" } },
    from: new Date(Date.now() - 3600_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString(),
    bucketSeconds: 30, filters: [], groupBy: ["region"],
  });
  expect(query.series).toHaveLength(2);
});

test("storage failure is explicit and leaves configuration visible", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.route("**/api/control/overview*", route => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":{"message":"unavailable"}}' }));
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Ingest statistics unavailable.")).toBeVisible();
  await page.getByRole("button", { name: "Daily", exact: true }).click();
  await expect(page.getByText("Ingest statistics unavailable.")).toBeVisible();
  await expect(page.getByLabel("Configuration")).toBeVisible();
});

test("overview rejects unsupported summary windows", async () => {
  const response = await fetch(`${fixture.controlOrigin}/api/control/overview?window=month`, { headers: { cookie } });
  expect(response.status).toBe(400);
});

test("namespace-only readers see permitted metrics without organization traffic", async () => {
  const empty = await fixture.mutate<{ id: string }>(cookie, "/api/control/namespaces", { name: "restricted" });
  const role = await fixture.mutate<{ id: string }>(cookie, "/api/control/roles", {
    name: "overview_reader", permissions: ["definitions:read"], namespaceAccess: { kind: "selected", namespaceIds: [empty.id] },
  });
  const invite = await fixture.mutate<{ url: string }>(cookie, "/api/control/organizations/invitations", {
    email: "overview-reader@example.test", roleIds: [role.id],
  });
  await fixture.mutate("", "/api/auth/invitations/accept", {
    token: new URL(invite.url).hash.slice(1), name: "Overview reader", password: "overview-reader-password",
  });
  const login = await fetch(`${fixture.controlOrigin}/api/auth/login`, { method: "POST",
    headers: { origin: fixture.controlOrigin, "content-type": "application/json" },
    body: JSON.stringify({ identifier: "overview-reader@example.test", password: "overview-reader-password" }),
  });
  expect(login.status).toBe(200);
  const readerCookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;
  const result = await overview(readerCookie);
  expect(result.traffic).toBeNull();
  expect(result.metrics).toEqual([]);
  const denied = await fetch(`${fixture.controlOrigin}/api/control/overview?metricId=${metricId}`, { headers: { cookie: readerCookie } });
  expect(denied.status).toBe(404);
  // A definitions-only grant is sufficient for operational statistics in its namespace.
  await fixture.request(cookie, "PATCH", `/api/control/roles/${role.id}`, {
    revision: 1, name: "overview_reader", permissions: ["definitions:read"], namespaceAccess: { kind: "selected", namespaceIds: [namespaceId] },
  });
  const permitted = await overview(readerCookie);
  expect(permitted.traffic).toBeNull();
  expect(permitted.metrics.map(m => m.metricId)).toEqual([metricId]);
  expect(permitted.metrics[0].observations).toBe(2);
});
