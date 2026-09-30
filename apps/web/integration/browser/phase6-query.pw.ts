import { expect, test } from "@playwright/test";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";
import { formatMeasurementValue } from "../../lib/ui/query-browser";
import { chooseSelectOption } from "./select-helper";

let fixture: FullStackFixture;
let derivedDefinitionId: string;
let scaledDefinitionId: string;
let queryCookie: string;
let queryNamespaceId: string;

const phase6 = process.env.BAYOU_ACCEPTANCE_PHASE === "6";
test.skip(!phase6, "Phase 6 browser acceptance runs only in BAYOU_ACCEPTANCE_PHASE=6 mode");

test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  const cookie = await fixture.login();
  const namespaceId = queryNamespaceId = await fixture.defaultNamespaceId(cookie);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Query acceptance events",
    selectors: [{ path: "queryAcceptance", expected: { type: "boolean", value: true } }],
    timestampSource: { kind: "wallClock" },
  });
  const draft = {
    namespaceId,
    name: "query_acceptance_amount",
    enabled: true,
    descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "amount",
    filterExpression: null,
    valueType: "numeric" as const,
    granularitySeconds: 30,
    rowSource: { kind: "event" as const },
    labels: [{ name: "region", path: "region", source: "event" as const }, { name: "platform", path: "platform", source: "event" as const }],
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
      (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default', '${metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:10', 30, ${301 + offset * 10}, map('region','us','platform','pc'), 10),
      ('default', '${metricId}', '2027-01-15 08:00:30', '2027-01-15 08:00:40', 30, ${302 + offset * 10}, map('region','us','platform','mobile'), 20),
      ('default', '${metricId}', '2027-01-15 08:04:00', '2027-01-15 08:04:10', 30, ${303 + offset * 10}, map('region','eu'), 30),
      ('default', '${metricId}', '2027-01-15 08:04:30', '2027-01-15 08:04:40', 30, ${304 + offset * 10}, map('region','eu','platform',''), 40)`, fixture.clickhouseDatabase);
  }

  // A second numeric source, so a derived metric has two real inputs to align.
  const errors = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
    ...draft,
    name: "query_acceptance_errors",
    valueExpression: "errors",
  });
  await fixture.clickhouse(`INSERT INTO metrics_ingest
    (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
    ('default', '${errors.value.metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:10', 30, 401, map('region','us','platform','pc'), 5),
    ('default', '${errors.value.metricId}', '2027-01-15 08:04:00', '2027-01-15 08:04:10', 30, 402, map('region','eu','platform','pc'), 5)`,
    fixture.clickhouseDatabase);

  // Error share over the two sources: 100 × errors ÷ (amount + errors), driven
  // by the amount metric and aligned on one canonical `region` dimension.
  const REGION = "eeeeeeee-0000-4000-8000-000000000001";
  derivedDefinitionId = (await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", {
    namespaceId,
    name: "query_acceptance_error_share",
    description: null,
    enabled: true,
    outputUnit: "percent",
    driverSlot: 6,
    outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }],
    inputs: [
      {
        slot: 6,
        alias: "amount",
        sourceDefinitionId: definition.value.definitionId,
        sourceMetricVersionId: current.value.metricId,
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
  })).definitionId;

  // One pinned aggregate scaled by a constant: the same driver metric, no
  // second input to join, and the same canonical `region` dimension.
  const SCALED_REGION = "eeeeeeee-0000-4000-8000-000000000002";
  scaledDefinitionId = (await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", {
    namespaceId,
    name: "query_acceptance_scaled_amount",
    description: null,
    enabled: true,
    outputUnit: "cents",
    driverSlot: 0,
    outputDimensions: [{ id: SCALED_REGION, name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }],
    inputs: [
      {
        slot: 0,
        alias: "amount",
        sourceDefinitionId: definition.value.definitionId,
        sourceMetricVersionId: current.value.metricId,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [{ outputDimensionId: SCALED_REGION, sourceLabelName: "region" }],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "omit",
      },
    ],
    formulaAst: {
      kind: "binary",
      op: "*",
      left: { kind: "input", slot: 0 },
      right: { kind: "constant", value: 100 },
    },
  })).definitionId;
  queryCookie = cookie;
});

test.afterAll(async () => { await fixture?.stop(); });

async function localInput(page: import("@playwright/test").Page, iso: string): Promise<string> {
  return page.evaluate((value) => {
    const date = new Date(value);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  }, iso);
}

test("an administrator charts every Phase 6 query shape with an accessible table", async ({ page }, testInfo) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: testInfo.outputPath("overview-desktop.png"), fullPage: true });
  await page.getByRole("link", { name: /^Metrics/ }).click();
  await expect(page.getByText("query_acceptance_amount", { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("metrics-desktop.png"), fullPage: true });
  await page.getByRole("navigation", { name: "Control plane" }).getByRole("link", { name: "Query", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Query", level: 1 })).toBeVisible();

  const query = page.getByRole("main");
  const runQuery = () => query.getByRole("button", { name: "Run query", exact: true }).first().click();
  const resultDisplay = query.getByRole("group", { name: "Result display" });
  const chart = query.getByRole("img", { name: "Aggregate query chart" });
  const table = query.getByRole("table", { name: "Aggregate query values" });

  await chooseSelectOption(page, query.getByLabel("Metric", { exact: true }), "query_acceptance_amount");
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
  await page.screenshot({ path: testInfo.outputPath("query-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("query-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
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
  // Three levels across two label sets are six scalar series, not two series
  // of object-valued points.
  await expect(query.getByText("6 series", { exact: true })).toBeVisible();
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

  // Shape 6: a derived source. It offers no aggregation and no all-history
  // control, groups by canonical dimensions, and renders exactly the values the
  // direct API returns for the same range.
  await chooseSelectOption(page, query.getByLabel("Metric", { exact: true }), "query_acceptance_error_share · equation");
  await expect(query.getByText("100 × (errors ÷ (amount + errors))")).toBeVisible();
  await expect(query.getByLabel("Aggregation")).toHaveCount(0);
  await expect(query.getByRole("group", { name: "Metric version" }).getByRole("button", { name: "All history" })).toHaveCount(0);
  await query.getByLabel("Output bucket (seconds)").fill("300");
  await runQuery();

  const direct = await fetch(`${fixture.controlOrigin}/api/query/v1`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: queryCookie },
    body: JSON.stringify({
      namespaceId: queryNamespaceId,
      source: { kind: "derived_metric", definitionId: derivedDefinitionId, version: { mode: "current" } },
      from: "2027-01-15T08:00:00Z",
      to: "2027-01-15T08:05:00Z",
      bucketSeconds: 300,
      groupBy: ["region"],
      filters: [],
    }),
  });
  expect(direct.status).toBe(200);
  const body = await direct.json() as {
    series: Array<{ measurement: { kind: string }; labels: Record<string, string>; points: Array<{ value: number }> }>;
  };
  expect(body.series.map(({ measurement }) => measurement.kind)).toEqual(["derived", "derived"]);
  // eu: 100 × 5 ÷ (70 + 5). us: 100 × 5 ÷ (30 + 5). Compared to a tolerance
  // because ClickHouse's evaluation order differs from JavaScript's by one ULP.
  expect(body.series.map(({ labels }) => labels.region)).toEqual(["eu", "us"]);
  expect(body.series[0]!.points[0]!.value).toBeCloseTo(100 * 5 / 75, 10);
  expect(body.series[1]!.points[0]!.value).toBeCloseTo(100 * 5 / 35, 10);

  await expect(query.getByText("2 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  await expect(chart.locator(".recharts-line")).toHaveCount(2);
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  for (const series of body.series) {
    await expect(table.getByRole("cell", { name: formatMeasurementValue(series.points[0]!.value), exact: true })).toBeVisible();
  }
  await expect(table.getByText("equation", { exact: true }).first()).toBeVisible();
});

/**
 * A derived source with a single pinned input is not a special query shape: the
 * console charts it and the direct API returns the same numbers, over the same
 * five-minute range as every other Phase 6 assertion.
 */
test("an administrator charts a single-input derived metric", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("navigation", { name: "Control plane" }).getByRole("link", { name: "Query", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Query", level: 1 })).toBeVisible();

  const query = page.getByRole("main");
  const resultDisplay = query.getByRole("group", { name: "Result display" });
  const chart = query.getByRole("img", { name: "Aggregate query chart" });
  const table = query.getByRole("table", { name: "Aggregate query values" });

  await chooseSelectOption(page, query.getByLabel("Metric", { exact: true }), "query_acceptance_scaled_amount · equation");
  await expect(query.getByText("amount × 100")).toBeVisible();
  await expect(query.getByLabel("Aggregation")).toHaveCount(0);
  await query.getByLabel("From (local time)").fill(await localInput(page, "2027-01-15T08:00:00Z"));
  await query.getByLabel("To (local time)").fill(await localInput(page, "2027-01-15T08:05:00Z"));
  await query.getByLabel("Output bucket (seconds)").fill("300");
  await query.getByRole("button", { name: "Run query", exact: true }).first().click();

  const direct = await fetch(`${fixture.controlOrigin}/api/query/v1`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: queryCookie },
    body: JSON.stringify({
      namespaceId: queryNamespaceId,
      source: { kind: "derived_metric", definitionId: scaledDefinitionId, version: { mode: "current" } },
      from: "2027-01-15T08:00:00Z",
      to: "2027-01-15T08:05:00Z",
      bucketSeconds: 300,
      groupBy: ["region"],
      filters: [],
    }),
  });
  expect(direct.status).toBe(200);
  const body = await direct.json() as {
    series: Array<{ measurement: { kind: string }; labels: Record<string, string>; points: Array<{ value: number }> }>;
  };
  expect(body.series.map(({ measurement }) => measurement.kind)).toEqual(["derived", "derived"]);
  // eu: (30 + 40) × 100. us: (10 + 20) × 100.
  expect(body.series.map(({ labels }) => labels.region)).toEqual(["eu", "us"]);
  expect(body.series[0]!.points[0]!.value).toBeCloseTo(7000, 6);
  expect(body.series[1]!.points[0]!.value).toBeCloseTo(3000, 6);

  await expect(query.getByText("2 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  await expect(chart.locator(".recharts-line")).toHaveCount(2);
  await resultDisplay.getByRole("button", { name: "Table" }).click();
  await expect(table.getByRole("cell", { name: formatMeasurementValue(7000), exact: true })).toBeVisible();
  await expect(table.getByRole("cell", { name: formatMeasurementValue(3000), exact: true })).toBeVisible();
  await expect(table.getByText("equation", { exact: true }).first()).toBeVisible();
});
