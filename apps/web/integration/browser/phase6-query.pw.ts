import { expect, test } from "@playwright/test";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

let fixture: FullStackFixture;
let definitionId: string;

const phase6 = process.env.BAYOU_ACCEPTANCE_PHASE === "6";
test.skip(!phase6, "Phase 6 browser acceptance runs only in BAYOU_ACCEPTANCE_PHASE=6 mode");

test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  const cookie = await fixture.login();
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Query acceptance events",
    selectors: [{ path: "queryAcceptance", expected: { type: "boolean", value: true } }],
  });
  const definition = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
    name: "Query acceptance amount",
    enabled: true,
    descriptorIds: [descriptor.value.descriptorId],
    valueExpression: "amount",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }],
    timestampSource: { kind: "wallClock" },
  });
  definitionId = definition.value.definitionId;
  await fixture.clickhouse(`INSERT INTO metrics_ingest
    (metric_id, bucket_ts, granularity_s, label_hash, labels, value) VALUES
    ('${definition.value.metricId}', '2027-01-15 08:00:00', 30, 301, map('region','us','platform','pc'), 10),
    ('${definition.value.metricId}', '2027-01-15 08:00:30', 30, 302, map('region','us','platform','mobile'), 20),
    ('${definition.value.metricId}', '2027-01-15 08:04:00', 30, 303, map('region','eu'), 30),
    ('${definition.value.metricId}', '2027-01-15 08:04:30', 30, 304, map('region','eu','platform',''), 40)`, fixture.clickhouseDatabase);
});

test.afterAll(async () => { await fixture?.stop(); });

async function localInput(page: import("@playwright/test").Page, iso: string): Promise<string> {
  return page.evaluate((value) => {
    const date = new Date(value);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  }, iso);
}

test("an administrator charts every Phase 6 query shape with an accessible table", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();

  const browser = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Data browser" }) });
  await browser.getByLabel("Metric definition").selectOption(definitionId);
  await browser.getByLabel("From (local time)").fill(await localInput(page, "2027-01-15T08:00:00Z"));
  await browser.getByLabel("To (local time)").fill(await localInput(page, "2027-01-15T08:05:00Z"));

  // Shape 1: scan at stored granularity with the full declared-label projection.
  await browser.getByRole("button", { name: "Run query" }).click();
  await expect(browser.getByRole("table", { name: "Aggregate query values" })).toBeVisible();
  const chart = browser.getByRole("img", { name: "Aggregate query chart" });
  await expect(chart).toBeVisible();
  await expect(browser.getByText("4 points across 4 series")).toBeVisible();
  await expect(chart.locator("polyline")).toHaveCount(4);
  await expect(chart.locator("circle")).toHaveCount(4);

  // Shape 2: partial-label rollup.
  await browser.getByLabel("platform").uncheck();
  await browser.getByRole("button", { name: "Run query" }).click();
  await expect(browser.getByText("4 points across 2 series")).toBeVisible();
  await expect(chart.locator("polyline")).toHaveCount(2);

  // Shape 3: coarser 5-minute output bucket.
  await browser.getByLabel("Output bucket (seconds)").fill("300");
  await browser.getByRole("button", { name: "Run query" }).click();
  await expect(browser.getByText("2 points across 2 series")).toBeVisible();
  await expect(chart.locator("polyline")).toHaveCount(2);

  // Global projection is also usable, not an implicit special case.
  await browser.getByLabel("region").uncheck();
  await browser.getByRole("button", { name: "Run query" }).click();
  await expect(browser.getByText("1 points across 1 series")).toBeVisible();
  await expect(browser.getByRole("cell", { name: "All labels" })).toBeVisible();
  await expect(chart.locator("polyline")).toHaveCount(1);

  // Shape 4: missing-aware negative filter. Missing platform and mobile match.
  await browser.getByLabel("region").check();
  await browser.getByRole("button", { name: "Add filter" }).click();
  await browser.getByLabel("Filter 1 label").selectOption("platform");
  await browser.getByLabel("Filter 1 operator").selectOption("not_like");
  await browser.getByLabel("Filter 1 value").fill("p%");
  await browser.getByRole("button", { name: "Run query" }).click();
  await expect(browser.getByRole("cell", { name: "70" })).toBeVisible();
  await expect(browser.getByRole("cell", { name: "20", exact: true })).toBeVisible();
  await expect(chart.locator("polyline")).toHaveCount(2);

  // Shape 5: several percentiles come back from one query and remain tabular.
  await browser.getByLabel("Aggregation").selectOption("percentiles");
  await browser.getByRole("textbox", { name: /^Percentiles/ }).fill("0.5, 0.99, 0.999");
  await browser.getByRole("button", { name: "Run query" }).click();
  const table = browser.getByRole("table", { name: "Aggregate query values" });
  await expect(table.getByText("p50", { exact: true }).first()).toBeVisible();
  await expect(table.getByText("p99", { exact: true }).first()).toBeVisible();
  await expect(table.getByText("p99.9", { exact: true }).first()).toBeVisible();
  await expect(chart.locator("polyline")).toHaveCount(6);
  await expect(chart.locator("circle")).toHaveCount(6);
});
