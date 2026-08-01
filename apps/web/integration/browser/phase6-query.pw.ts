import { expect, test } from "@playwright/test";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";
import { chooseSelectOption } from "./select-helper";

let fixture: FullStackFixture;

const phase6 = process.env.BAYOU_ACCEPTANCE_PHASE === "6";
test.skip(!phase6, "Phase 6 browser acceptance runs only in BAYOU_ACCEPTANCE_PHASE=6 mode");

test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  const cookie = await fixture.login();
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Query acceptance events",
    selectors: [{ path: "queryAcceptance", expected: { type: "boolean", value: true } }],
    timestampSource: { kind: "wallClock" },
  });
  const draft = {
    name: "Query acceptance amount",
    enabled: true,
    descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "amount",
    filterExpression: null,
    valueType: "numeric" as const,
    granularitySeconds: 30,
    labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }],
    timestampSource: { kind: "wallClock" as const },
  };
  const definition = await fixture.mutate<{ value: { definitionId: string; metricId: string; revision: number } }>(cookie, "/api/control/definitions", draft);
  const current = await fixture.request<{ value: { metricId: string } }>(cookie, "PATCH", `/api/control/definitions/${definition.value.definitionId}`, {
    ...draft,
    valueExpression: "amount + 0",
    revision: definition.value.revision,
  });
  for (const [offset, metricId] of [definition.value.metricId, current.value.metricId].entries()) {
    await fixture.clickhouse(`INSERT INTO metrics_ingest
      (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('${metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:10', 30, ${301 + offset * 10}, map('region','us','platform','pc'), 10),
      ('${metricId}', '2027-01-15 08:00:30', '2027-01-15 08:00:40', 30, ${302 + offset * 10}, map('region','us','platform','mobile'), 20),
      ('${metricId}', '2027-01-15 08:04:00', '2027-01-15 08:04:10', 30, ${303 + offset * 10}, map('region','eu'), 30),
      ('${metricId}', '2027-01-15 08:04:30', '2027-01-15 08:04:40', 30, ${304 + offset * 10}, map('region','eu','platform',''), 40)`, fixture.clickhouseDatabase);
  }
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
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("link", { name: "Query", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Query", level: 1 })).toBeVisible();

  const query = page.getByRole("main");
  const runQuery = () => query.getByRole("button", { name: "Run query", exact: true }).first().click();
  const resultDisplay = query.getByRole("group", { name: "Result display" });
  const chart = query.getByRole("img", { name: "Aggregate query chart" });
  const table = query.getByRole("table", { name: "Aggregate query values" });

  await chooseSelectOption(page, query.getByLabel("Metric definition"), "Query acceptance amount");
  await query.getByLabel("From (local time)").fill(await localInput(page, "2027-01-15T08:00:00Z"));
  await query.getByLabel("To (local time)").fill(await localInput(page, "2027-01-15T08:05:00Z"));

  // Shape 1: scan at stored granularity with the full declared-label projection.
  await runQuery();
  await expect(chart).toBeVisible();
  await expect(query.getByText("4 points", { exact: true })).toBeVisible();
  await expect(query.getByText("4 series", { exact: true })).toBeVisible();
  await expect(chart.locator(".recharts-line")).toHaveCount(4);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(4);
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  await expect(table).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(5);
  await resultDisplay.getByRole("button", { name: "Chart" }).click();

  // Shape 2: partial-label rollup.
  await query.getByRole("checkbox", { name: "platform" }).click();
  await expect(query.getByRole("checkbox", { name: "platform" })).not.toBeChecked();
  await runQuery();
  await expect(query.getByText("4 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  await expect(chart.locator(".recharts-line")).toHaveCount(2);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(4);

  // Shape 3: coarser 5-minute output bucket.
  await query.getByLabel("Output bucket (seconds)").fill("300");
  await runQuery();
  await expect(query.getByText("2 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  await expect(chart.locator(".recharts-line")).toHaveCount(2);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(2);

  // Global projection is also usable, not an implicit special case.
  await query.getByRole("checkbox", { name: "region" }).click();
  await expect(query.getByRole("checkbox", { name: "region" })).not.toBeChecked();
  await runQuery();
  await expect(query.getByText("1 points", { exact: true })).toBeVisible();
  await expect(query.getByText("1 series", { exact: true })).toBeVisible();
  await expect(chart.locator(".recharts-line")).toHaveCount(1);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(1);
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  await expect(table.getByRole("cell", { name: "All labels" })).toBeVisible();
  await resultDisplay.getByRole("button", { name: "Chart" }).click();

  // Shape 4: missing-aware negative filter. Missing platform and mobile match.
  await query.getByRole("checkbox", { name: "region" }).click();
  await expect(query.getByRole("checkbox", { name: "region" })).toBeChecked();
  await query.getByRole("button", { name: "Add filter" }).click();
  await chooseSelectOption(page, query.getByLabel("Filter 1 label"), "platform");
  await chooseSelectOption(page, query.getByLabel("Filter 1 operator"), "not_like");
  await query.getByLabel("Filter 1 values").fill("p%");
  await runQuery();
  await expect(query.getByText("2 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  await expect(table.getByRole("cell", { name: "70", exact: true })).toBeVisible();
  await expect(table.getByRole("cell", { name: "20", exact: true })).toBeVisible();
  await resultDisplay.getByRole("button", { name: "Chart" }).click();
  await expect(chart.locator(".recharts-line")).toHaveCount(2);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(2);

  // Shape 5: several percentiles come back from one query and remain tabular.
  await chooseSelectOption(page, query.getByLabel("Aggregation"), "percentiles");
  await query.getByRole("textbox", { name: /^Percentiles/ }).fill("0.5, 0.99, 0.999");
  await runQuery();
  await expect(query.getByText("6 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  await expect(table.getByText("p50", { exact: true }).first()).toBeVisible();
  await expect(table.getByText("p99", { exact: true }).first()).toBeVisible();
  await expect(table.getByText("p99.9", { exact: true }).first()).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(7);
  await resultDisplay.getByRole("button", { name: "Chart" }).click();
  await expect(chart.locator(".recharts-line")).toHaveCount(6);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(6);

  // Compatible history uses metadata shared by both versions and a common bucket.
  await query.getByRole("button", { name: "Remove filter 1" }).click();
  await query.getByRole("group", { name: "Metric version" }).getByRole("button", { name: "All history" }).click();
  await chooseSelectOption(page, query.getByLabel("Aggregation"), "sum");
  await query.getByLabel("Output bucket (seconds)").fill("300");
  await runQuery();
  await expect(query.getByText("8 points", { exact: true })).toBeVisible();
  await expect(query.getByText("8 series", { exact: true })).toBeVisible();
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  await expect(table.getByRole("cell", { name: "v1" }).first()).toBeVisible();
  await expect(table.getByRole("cell", { name: "v2" }).first()).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(9);
  await resultDisplay.getByRole("button", { name: "Chart" }).click();
  await expect(chart.locator(".recharts-line")).toHaveCount(8);
  await expect(chart.locator(".recharts-line-dots circle")).toHaveCount(8);
});
