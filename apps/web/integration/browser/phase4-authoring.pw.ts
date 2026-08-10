import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  FullStackFixture,
  PHASE4_ADMIN,
  PHASE4_EVENT_JSON,
} from "../full-stack-fixture";
import { chooseSelectOption } from "./select-helper";

let fixture: FullStackFixture;
const acceptancePhase = process.env.BAYOU_ACCEPTANCE_PHASE;
const phase5 = acceptancePhase === "5";
test.skip(acceptancePhase !== "4" && acceptancePhase !== "5", "Authoring journey is covered by Phase 4 and 5 modes");

async function choosePathOption(page: Page, field: Locator, path: string): Promise<void> {
  await field.click();
  // Clear an auto-selected discovery value, then type only a one-character
  // search prefix and commit the full discovered option; the journey never
  // authors paths by filling arbitrary raw text.
  await field.fill("");
  await field.pressSequentially(path[0]!);
  await expect(field).toHaveAttribute("aria-controls", /.+/);
  const popupId = await field.getAttribute("aria-controls");
  const escapedPath = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.locator(`[id="${popupId}"]`)
    .getByRole("option", { name: new RegExp(`^${escapedPath}\\b`) })
    .click();
  await expect(field).toHaveValue(path);
}

async function localInput(page: Page, iso: string): Promise<string> {
  return page.evaluate((value) => {
    const date = new Date(value);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  }, iso);
}

test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
});

test.afterAll(async () => {
  await fixture?.stop();
});

test("an administrator authors a metric and visibly observes collection", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  const pageErrors: string[] = [];
  let previewRequests = 0;
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("/api/control/definitions/preview")) previewRequests += 1;
  });

  await page.getByRole("link", { name: "Descriptors" }).click();
  await expect(page.getByRole("heading", { name: "Descriptors" })).toBeVisible();
  await page.getByRole("link", { name: "New descriptor" }).click();
  await expect(page.getByRole("heading", { name: "New descriptor" })).toBeVisible();

  await page.getByRole("button", { name: "Paste example JSON" }).click();
  await page.getByLabel("Fallback event JSON").fill(PHASE4_EVENT_JSON);
  await page.getByRole("button", { name: "Use this event" }).click();

  await page.getByLabel("Descriptor name").fill("Browser acceptance");
  // Plain language, not Key/Match: the rule is chosen from what the example
  // actually carries.
  await expect(page.getByRole("button", { name: "Match", exact: true })).toHaveCount(0);
  const identityRule = page.getByLabel("Identity rule for acceptance");
  await identityRule.click();
  // Select's popup is transiently mounted by Base UI; keyboard selection
  // keeps this journey on the accessible listbox rather than racing its
  // portal's opening animation.
  await expect(page.getByRole("option", { name: /^Ignore this field/ })).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(identityRule).toContainText("Require true");
  await page.getByRole("button", { name: "Continue" }).click();
  // Creation leaves the new Timestamp step on its arrival-time default; the
  // edit pass below is what switches this descriptor to the event field.
  await page.getByRole("button", { name: "Continue" }).click();


  if (phase5) {
    await page.getByRole("checkbox", { name: "Retain future matching events" }).click();
    await expect(page.getByRole("checkbox", { name: "Retain future matching events" })).toBeChecked();
    await expect(page.getByText("Retaining", { exact: true })).toBeVisible();
    await page.getByLabel("Retention (hours)").fill("48");
  }
  await page.getByRole("button", { name: "Continue" }).click();

  // Review speaks the descriptor's behaviour before it speaks its selectors.
  await expect(page.getByText(
    "Matches when acceptance is exactly true.",
    { exact: false },
  ).first()).toBeVisible();
  await page.getByRole("button", { name: "Technical selector details" }).click();
  const descriptorReview = page.getByRole("table", { name: "Ordered descriptor selectors" });
  await expect(descriptorReview.getByRole("row").filter({ hasText: "acceptance" })).toContainText("match");
  await expect(descriptorReview.getByRole("row").filter({ hasText: "acceptance" })).toContainText("true");
  await page.getByRole("button", { name: "Create descriptor" }).click();
  // Creation redirects on its own; there is no link left for the operator to
  // notice, and Back cannot resubmit the committed form.
  await expect(page.getByRole("link", { name: "Open created descriptor" })).toHaveCount(0);

  await expect(page.getByRole("heading", { name: "Browser acceptance" })).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Descriptor created and active." }).first(),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/descriptors\/[0-9a-f-]+$/);
  await page
    .getByRole("navigation", { name: "Wizard steps" })
    .getByRole("button", { name: "Identify" })
    .click();
  await page.getByLabel("Descriptor name").fill("Browser acceptance edited");
  // The timestamp policy is authored once here, on the descriptor. The metric
  // below deliberately leaves it alone and inherits it.
  await page
    .getByRole("navigation", { name: "Wizard steps" })
    .getByRole("button", { name: "Timestamp" })
    .click();
  await page
    .getByRole("group", { name: "Timestamp source" })
    .getByRole("button", { name: "Event field" })
    .click();
  await page.getByLabel("Timestamp event path").fill("payload.timestamp");
  await chooseSelectOption(page, page.getByLabel("Timestamp encoding"), "Epoch milliseconds");
  if (phase5) {
    await page
      .getByRole("navigation", { name: "Wizard steps" })
      .getByRole("button", { name: "Retention" })
      .click();
    await expect(page.getByRole("checkbox", { name: "Retain future matching events" })).toBeChecked();
    await expect(page.getByText("Retaining", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Retention (hours)")).toHaveValue("48");
  }
  await page
    .getByRole("navigation", { name: "Wizard steps" })
    .getByRole("button", { name: "Review" })
    .click();
  await page.getByRole("button", { name: "Save descriptor" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Descriptor and retention settings saved." })).toBeVisible();
  await page.getByRole("link", { name: "Back to descriptors" }).click();

  const descriptorsTable = page.getByRole("table", { name: "Descriptors" });
  let descriptorRow = descriptorsTable.getByRole("row").filter({ hasText: "Browser acceptance edited" });
  await expect(descriptorRow).toBeVisible();
  await expect(descriptorRow.getByRole("img", { name: "Active descriptor" })).toBeVisible();
  await expect(descriptorRow).toContainText(phase5 ? "48h" : "off");

  if (phase5) {
    await page.getByRole("link", { name: "Retention & AI" }).click();
    await expect(page.getByRole("heading", { name: "Retention & AI" })).toBeVisible();
    await page.getByRole("button", { name: "Unmatched-event rate" }).click();
    await expect(page.getByText("The true rate counts every accepted unmatched event", { exact: false })).toBeVisible();
    await expect(page.getByText("Retained samples are quota-capped and are never presented as a traffic rate", { exact: false })).toBeVisible();
  }

  await page.goto(`${fixture.controlOrigin}/metrics`);
  await expect(page.getByRole("heading", { name: "Metric catalog" })).toBeVisible();
  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New metric" }).click();
  await expect(page.getByRole("heading", { name: "New metric" })).toBeVisible();

  await chooseSelectOption(page, page.getByLabel("Descriptor / index"), "Browser acceptance edited");
  await page.getByLabel("Fallback JSON event").fill(PHASE4_EVENT_JSON);
  await page.getByRole("button", { name: "Use this index" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  const valueExpression = page.getByRole("combobox", { name: "Value path", exact: true });
  await valueExpression.fill("payload.");
  await expect(valueExpression).toHaveAttribute("aria-invalid", "true");
  await valueExpression.fill("payload.amount");
  await valueExpression.press("Escape");

  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByLabel("Filter expression").fill("acceptance == true");
  await page.getByRole("button", { name: "Add label" }).click();
  // The display name is derived from the path as it is typed.
  await page.getByLabel("Label 1 event path").fill("payload.region");
  await expect(page.getByLabel("Label 1 display name")).toHaveValue("region");
  // Left on the inherited default: the descriptor's field policy is what the
  // preview below must resolve and report.
  await expect(
    page.getByRole("group", { name: "Timestamp source" })
      .getByRole("button", { name: "Descriptor default" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Zen expression is valid").first()).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByLabel("Metric name").fill("Checkout latency");
  await expect(page.getByLabel("Metric authoring wizard").getByRole("alert")).toHaveText("Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit.");
  await expect(page.getByRole("button", { name: "Create definition" })).toBeDisabled();
  await page.getByLabel("Metric name").fill("browser_amount");
  await page.getByLabel("Description").fill("Browser-created numeric metric");
  await page.getByRole("button", { name: "Advanced: scheduling across descriptors" }).click();
  await expect(page.getByLabel("Enabled")).toBeChecked();
  await expect(page.getByRole("button", { name: "Create definition" })).toBeEnabled();
  expect(previewRequests).toBe(0);
  await page.getByRole("button", { name: "Create definition" }).click();

  const metricsPane = page.locator('section[aria-label="Metrics"]');
  let metricRow = metricsPane.getByRole("link").filter({ hasText: "browser_amount" });
  await expect(metricRow).toBeVisible();
  await expect(metricRow).toContainText("metric");
  await expect(metricRow).toContainText("Browser-created numeric metric");
  await expect(metricRow.getByRole("img", { name: "Online" })).toBeVisible();
  await expect(metricRow).toContainText("v1");
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());


  await page.getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.getByRole("button", { name: "Send event after activation" }).click();
  await expect(page.getByRole("button", { name: "Create an ingestion key" })).toHaveCount(0);
  await expect(page.getByLabel("Paste an ingestion key")).toHaveCount(0);
  await page.getByRole("button", { name: "Send event", exact: true }).click();
  const testEventReceipt = page.getByLabel("Test event receipt");
  await expect(testEventReceipt).toHaveAttribute("aria-busy", "false");
  await expect(testEventReceipt).toContainText("Test event accepted");
  await expect(testEventReceipt).toContainText("1 event accepted · 1 target row committed");
  await expect(page.getByText("Accepted 1", { exact: true }).last()).toBeVisible();
  await expect(page.getByText("1 target rows committed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close" }).first().click();
  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await metricRow.click();
  await expect(page.getByText("Data received", { exact: true })).toBeVisible({ timeout: 30_000 });

  await page.getByRole("link", { name: "Ingestion keys" }).click();
  await expect(page.getByRole("heading", { name: "Ingestion keys" })).toBeVisible();
  await page.getByLabel("Key name").fill("Browser producer");
  await page.getByRole("button", { name: "Generate key" }).click();
  const secretPanel = page.getByRole("alert").filter({ hasText: "Copy this key now" });
  await expect(secretPanel).toContainText("Copy this key now");
  expect((await secretPanel.getByText(/^byu_/).textContent())?.trim()).toMatch(/^byu_/);

  const keyRow = page
    .getByRole("table", { name: "Ingestion API keys" })
    .getByRole("row")
    .filter({ hasText: "Browser producer" });
  page.once("dialog", (dialog) => dialog.accept());
  await keyRow.getByRole("button", { name: "Revoke ingestion key Browser producer" }).click();
  await expect(keyRow).toContainText("Revoked");

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await metricRow.click();
  await expect(pageErrors).toEqual([]);
  await page.getByRole("link", { name: "Edit browser_amount" }).click();
  await expect(page.getByRole("heading", { name: "Edit browser_amount" })).toBeVisible();
  let catalogRequests = 0;
  let releaseCatalogRefresh: (() => void) | undefined;
  let resolveCatalogRefreshHandled: (() => void) | undefined;
  let catalogRefreshHandled: Promise<void> | undefined;
  const catalogRoute = /\/api\/control\/descriptors\/[^/]+\/catalog\?limit=200$/;
  if (phase5) {
    await page.route(catalogRoute, async (route) => {
      catalogRequests += 1;
      if (catalogRequests === 2) {
        catalogRefreshHandled = new Promise<void>((resolve) => {
          resolveCatalogRefreshHandled = resolve;
        });
        await new Promise<void>((resolve) => {
          releaseCatalogRefresh = resolve;
        });
        await route.continue();
        resolveCatalogRefreshHandled?.();
        return;
      }
      await route.continue();
    });
  }
  await page.getByRole("button", { name: "Change index values" }).click();

  try {
    if (phase5) {
      await expect(page.getByLabel("Automatically loaded grounding payload")).toContainText('"amount": 49.5', { timeout: 30_000 });
      await expect.poll(() => catalogRequests).toBeGreaterThanOrEqual(2);
      await expect(page.getByText("Loading the matching retained payload…", { exact: true })).toBeHidden();
      await expect(page.getByRole("button", { name: "Use this index" })).toBeEnabled();
    } else {
      await page.getByLabel("Fallback JSON event").fill(PHASE4_EVENT_JSON);
    }
  } finally {
    releaseCatalogRefresh?.();
    if (catalogRefreshHandled) await catalogRefreshHandled;
    if (phase5) await page.unroute(catalogRoute);
  }
  await page.getByRole("button", { name: "Use this index" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("combobox", { name: "Value path", exact: true }).fill("payload.amount + 0");
  await page.getByRole("combobox", { name: "Value path", exact: true }).press("Escape");
  await expect(page.getByLabel("Zen expression is valid").first()).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("New metric version required.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Run preview" }).click();
  await expect(page.getByRole("status").filter({ hasText: "49.5 (numeric)" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Save definition" }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await expect(metricRow).toBeVisible();
  await expect(page.locator('section[aria-label="Metrics"]').getByText("v2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Disable browser_amount" }).click();
  await expect(page.getByRole("button", { name: "Enable browser_amount" })).toBeVisible();

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  await expect(page.getByRole("heading", { name: "Metric catalog" })).toBeVisible();
  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New metric" }).click();
  await expect(page.getByRole("heading", { name: "New metric" })).toBeVisible();

  await chooseSelectOption(page, page.getByLabel("Descriptor / index"), "Browser acceptance edited");
  const fallbackEvent = page.getByLabel("Fallback JSON event");
  if (await fallbackEvent.count()) await fallbackEvent.fill(PHASE4_EVENT_JSON);
  await page.getByRole("button", { name: "Use this index" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  const arrayModeTrigger = page.locator('button[aria-controls="row-source-controls"]');
  await expect(arrayModeTrigger).toBeVisible();
  await expect(arrayModeTrigger).toHaveAttribute("aria-expanded", "false");
  await arrayModeTrigger.click();
  await expect(arrayModeTrigger).toHaveAttribute("aria-expanded", "true");
  await expect(arrayModeTrigger).toHaveAttribute("aria-controls", "row-source-controls");
  const rowSourcePath = page.getByRole("combobox", { name: "For each item in", exact: true });
  await choosePathOption(page, rowSourcePath, "data");
  await expect(page.getByText("Have an array? Extract one metric value from each item.", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Array · 2 items" })).toBeVisible();

  const arrayValuePath = page.getByRole("combobox", { name: "Value from each item", exact: true });
  await choosePathOption(page, arrayValuePath, "item.value");
  await expect(page.getByText("Use `item` for the current array item and `event` for the whole event.", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "2 numeric values · 5, 12" })).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Add label", exact: true }).click();
  await chooseSelectOption(page, page.locator("#label-1-source"), "Event");
  const eventLabelPath = page.getByRole("combobox", { name: "Label 1 event path", exact: true });
  await choosePathOption(page, eventLabelPath, "appName");
  await expect(page.getByLabel("Label 1 display name")).toHaveValue("appName");

  await page.getByRole("button", { name: "Add label", exact: true }).click();
  await expect(page.locator("#label-2-source")).toContainText("Each item");
  const itemLabelPath = page.getByRole("combobox", { name: "Label 2 item path", exact: true });
  await choosePathOption(page, itemLabelPath, "region");
  await expect(page.getByLabel("Label 2 display name")).toHaveValue("region");
  await expect(rowSourcePath).toHaveValue("data");
  await expect(arrayValuePath).toHaveValue("item.value");
  await expect(eventLabelPath).toHaveValue("appName");
  await expect(itemLabelPath).toHaveValue("region");
  await expect(page.getByLabel("Zen expression is valid").first()).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByLabel("Metric name").fill("browser_array_amount");
  await page.getByLabel("Description").fill("Browser-created array numeric metric");
  await page.getByRole("button", { name: "Definition wire contract" }).click();
  await page.getByRole("button", { name: "Run preview" }).click();
  const extractionPreview = page.getByRole("table", { name: "Extraction preview rows" });
  await expect(extractionPreview).toBeVisible();
  const extractionRows = extractionPreview.getByRole("row");
  await expect(extractionRows).toHaveCount(3);
  const previewRowA = extractionRows.filter({ hasText: "5" });
  const previewRowB = extractionRows.filter({ hasText: "12" });
  await expect(previewRowA).toHaveCount(1);
  await expect(previewRowA).toContainText("5");
  await expect(previewRowA).toContainText("foo");
  await expect(previewRowB).toHaveCount(1);
  await expect(previewRowB).toContainText("12");
  await expect(previewRowB).toContainText("foo");
  await expect(page.getByRole("status").filter({ hasText: "2 rows emitted · 0 missed · 0 failed" })).toBeVisible();
  await expect(page.getByText(
    "For each item in data, emit item.value; copy event appName; use item region. This sample emits 2 rows.",
    { exact: true },
  )).toBeVisible();
  await page.getByRole("button", { name: "Advanced: scheduling across descriptors" }).click();
  await expect(page.getByRole("button", { name: "Create definition" })).toBeEnabled();
  await page.getByRole("button", { name: "Create definition" }).click();

  let arrayMetricRow = page.locator('section[aria-label="Metrics"]').getByRole("link").filter({ hasText: "browser_array_amount" });
  await expect(arrayMetricRow).toBeVisible();
  await expect(arrayMetricRow).toContainText("metric");
  await expect(arrayMetricRow).toContainText("Browser-created array numeric metric");
  await expect(arrayMetricRow.getByRole("img", { name: "Online" })).toBeVisible();
  await expect(arrayMetricRow).toContainText("v1");
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());

  await page.getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.getByRole("button", { name: "Open test-event sender" }).click();
  await page.getByRole("button", { name: "Send event", exact: true }).click();
  const arrayEventReceipt = page.getByLabel("Test event receipt");
  await expect(arrayEventReceipt).toHaveAttribute("aria-busy", "false");
  await expect(arrayEventReceipt).toContainText("Test event accepted");
  await expect(arrayEventReceipt).toContainText("1 event accepted · 2 target rows committed");
  await expect(page.getByText("Accepted 1", { exact: true }).last()).toBeVisible();
  await expect(page.getByText("2 target rows committed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close" }).first().click();

  await expect.poll(
    async () => (await fixture.metricRecord("browser_array_amount")).rows.length,
    { timeout: 30_000 },
  ).toBe(2);
  const arrayRecord = await fixture.metricRecord("browser_array_amount");
  expect(arrayRecord.rows.map(({ value, labels }) => ({ value, appName: labels.appName, region: labels.region })).sort((left, right) => left.value - right.value)).toEqual([
    { value: 5, appName: "foo", region: "A" },
    { value: 12, appName: "foo", region: "B" },
  ]);
  expect(new Set(arrayRecord.rows.map(({ bucket }) => bucket)).size).toBe(1);
  expect(new Set(arrayRecord.rows.map(({ labelHash }) => labelHash)).size).toBe(2);

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  arrayMetricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_array_amount", { exact: true });
  await arrayMetricRow.click();
  await expect(page.getByText("Data received", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("main").getByRole("link", { name: "Query", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Query" })).toBeVisible();
  const query = page.getByRole("main");
  await chooseSelectOption(page, query.getByLabel("Metric", { exact: true }), "browser_array_amount");
  await query.getByLabel("From (local time)").fill(await localInput(page, "2027-01-15T08:00:00Z"));
  await query.getByLabel("To (local time)").fill(await localInput(page, "2027-01-15T08:01:00Z"));
  await query.getByRole("button", { name: "Run query", exact: true }).first().click();
  await expect(query.getByText("2 points", { exact: true })).toBeVisible();
  await expect(query.getByText("2 series", { exact: true })).toBeVisible();
  const queryResults = query.getByRole("group", { name: "Result display" });
  await queryResults.getByRole("button", { name: "Table", exact: true }).click();
  const queryTable = query.getByRole("table", { name: "Aggregate query values" });
  await expect(queryTable).toBeVisible();
  await expect(queryTable.getByRole("row")).toHaveCount(3);
  const queryRowA = queryTable.getByRole("row").filter({ hasText: "region=A" });
  const queryRowB = queryTable.getByRole("row").filter({ hasText: "region=B" });
  await expect(queryRowA).toHaveCount(1);
  await expect(queryRowA).toContainText("appName=foo");
  await expect(queryRowA).toContainText("5");
  await expect(queryRowB).toHaveCount(1);
  await expect(queryRowB).toContainText("appName=foo");
  await expect(queryRowB).toContainText("12");

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  arrayMetricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_array_amount", { exact: true });
  await arrayMetricRow.click();
  await page.getByRole("button", { name: "Disable browser_array_amount" }).click();
  await expect(page.getByRole("button", { name: "Enable browser_array_amount" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Soft-delete browser_array_amount" }).click();
  await expect(arrayMetricRow).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "browser_array_amount soft-deleted" })).toBeVisible();

  await page.getByRole("link", { name: "Descriptors" }).click();
  descriptorRow = page
    .getByRole("table", { name: "Descriptors" })
    .getByRole("row")
    .filter({ hasText: "Browser acceptance edited" });
  page.once("dialog", (dialog) => dialog.accept());
  await descriptorRow.getByRole("button", { name: "Disable descriptor Browser acceptance edited" }).click();
  await expect(descriptorRow.getByRole("img", { name: "Disabled descriptor" })).toBeVisible();

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await metricRow.click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Soft-delete browser_amount" }).click();
  await expect(metricRow).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "browser_amount soft-deleted" })).toBeVisible();

  // Both metrics are disabled and soft-deleted, so nothing would be unscheduled:
  // the descriptor deletes and its history is explicitly preserved.
  await page.getByRole("link", { name: "Descriptors" }).click();
  descriptorRow = page
    .getByRole("table", { name: "Descriptors" })
    .getByRole("row")
    .filter({ hasText: "Browser acceptance edited" });
  await descriptorRow.getByRole("button", { name: "Delete descriptor Browser acceptance edited" }).click();
  await expect(page.getByRole("heading", { name: "Delete descriptor “Browser acceptance edited”?" })).toBeVisible();
  await page.getByRole("button", { name: "Delete descriptor", exact: true }).click();
  await expect(descriptorRow).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: "Descriptor deleted; associations and history were preserved." }),
  ).toBeVisible();

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  await expect(page.getByRole("button", { name: "Manage namespaces" })).toHaveCount(0);
  const namespaceTrigger = page.getByRole("combobox", { name: "Namespace" });
  await namespaceTrigger.click();
  await expect(namespaceTrigger).toHaveAttribute("aria-controls", /.+/);
  const namespacePopupId = await namespaceTrigger.getAttribute("aria-controls");
  await page.locator(`[id="${namespacePopupId}"]`).getByRole("option", { name: "Add", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Create namespace" })).toBeVisible();
  await page.getByLabel("Namespace name").fill("Browser acceptance namespace");
  const createResponse = page.waitForResponse((response) =>
    response.url().includes("/api/control/namespaces") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create namespace", exact: true }).click();
  const createdNamespace = await createResponse.then(async (response) => response.json() as Promise<{ id: string; name: string }>);
  await expect(namespaceTrigger).toContainText("Browser acceptance namespace");
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(`/metrics?namespace=${createdNamespace.id}`);
  await expect(page.getByText("No metrics in Browser acceptance namespace", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Namespaces" }).click();
  await expect(page.getByRole("heading", { name: "Namespaces" })).toBeVisible();
  const namespaceRow = page.getByRole("table", { name: "Namespaces" }).getByRole("row").filter({ hasText: "Browser acceptance namespace" });
  await expect(namespaceRow).toBeVisible();
  await namespaceRow.getByRole("button", { name: "Delete Browser acceptance namespace" }).click();
  await page.getByRole("button", { name: "Delete namespace", exact: true }).click();
  await expect(namespaceRow).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Deleted namespace Browser acceptance namespace." })).toBeVisible();
});
