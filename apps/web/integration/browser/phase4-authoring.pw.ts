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


async function attachMetricExample(page: Page, json = PHASE4_EVENT_JSON) {
  await page.getByRole("button", { name: "Try custom JSON", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Try custom examples" });
  await dialog.getByLabel("Example JSON").fill(json);
  await dialog.getByRole("button", { name: "Use examples", exact: true }).click();
}

async function attachRetainedMetricExample(page: Page) {
  await expect(page.getByLabel("Example results")).toContainText("foo");
  await expect(page.getByText(/retained example.*across matching key combinations/)).toBeVisible();
}



test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
});

test.afterAll(async () => {
  await fixture?.stop();
});

test("catalog search responds locally, preserves rapid edits, and restores browser history", async ({ page, context }) => {
  const cookie = await fixture.login();
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Catalog search events", selectors: [{ path: "searchTest", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" },
  });
  for (const name of ["search_checkout_amount", "search_checkout_count", "search_invoice_amount"]) {
    await fixture.mutate(cookie, "/api/control/definitions", {
      namespaceId, name, enabled: false, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "amount", filterExpression: null, valueType: "numeric", granularitySeconds: 30,
      rowSource: { kind: "event" }, labels: [], timestampSource: { kind: "wallClock" },
    });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${fixture.controlOrigin}/metrics?namespace=${namespaceId}&q=search_`);
  const search = page.getByPlaceholder("Filter by name");
  const rows = page.getByRole("list", { name: "Metrics", exact: true }).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(page).toHaveURL(/selected=/);

  // Search must work even when server navigation is unavailable. Any RSC
  // navigation here would unnecessarily reload the already available catalog.
  const serverNavigations: string[] = [];
  await page.route("**/metrics?**", async (route) => {
    if (route.request().headers().rsc === "1") {
      serverNavigations.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await search.fill("search_checkout");
  await expect(rows).toHaveCount(2);
  await expect(page).toHaveURL(/q=search_checkout&/);
  const previousUrl = page.url();
  // Create a distinct same-page history entry and check both traversal directions.
  await page.evaluate(() => window.history.pushState(null, "", window.location.href));
  await search.pressSequentially("_amount", { delay: 10 });
  await expect(search).toHaveValue("search_checkout_amount");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("search_checkout_amount");
  await expect(page).toHaveURL(/q=search_checkout_amount&/);
  await page.goBack();
  await expect(search).toHaveValue("search_checkout");
  await expect(rows).toHaveCount(2);
  await expect(page).toHaveURL(previousUrl);
  await page.goForward();
  await expect(search).toHaveValue("search_checkout_amount");
  await expect(rows).toHaveCount(1);
  await search.fill("no_such_metric");
  await expect(page.getByText("No metrics match this search", { exact: true })).toBeVisible();
  await search.fill("");
  await expect(rows).toHaveCount(3);
  await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBeNull();
  // Allow the former 200 ms timer to fire if the implementation regresses.
  await page.waitForTimeout(300);
  expect(serverNavigations).toEqual([]);
});

test("an administrator authors a metric and visibly observes collection", async ({ page }, testInfo) => {
  page.setDefaultTimeout(15_000);
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  const pageErrors: string[] = [];
  let previewRequests = 0;
  page.on("pageerror", (error) => { pageErrors.push(error.message); console.error("Browser error:", error.message); });
  page.on("request", (request) => {
    if (request.url().includes("/api/control/definitions/preview")) previewRequests += 1;
  });

  await page.getByRole("link", { name: "Descriptors" }).click();
  await expect(page.getByRole("heading", { name: "Descriptors" })).toBeVisible();
  await page.getByRole("link", { name: "New descriptor" }).click();
  await expect(page.getByRole("heading", { name: "New descriptor" })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole("heading", { name: "What identifies this family of events?" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Review and create this descriptor" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.screenshot({ path: testInfo.outputPath("descriptor-desktop.png"), fullPage: true });
  await page.getByRole("button", { name: "Paste JSON" }).click();
  await page.getByLabel("Example JSON").fill(PHASE4_EVENT_JSON);
  await page.getByRole("button", { name: "Add examples", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "What identifies this family of events?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });

  const descriptorName = page.getByLabel("Descriptor name");
  const localResponse = await descriptorName.evaluate(async (element) => {
    const input = element as HTMLInputElement;
    const value = "Browser timing sample";
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("HTML input value setter is unavailable");
    const started = performance.now();
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return {
      elapsedMs: performance.now() - started,
      reflected: input.value === value,
    };
  });
  expect(localResponse.reflected).toBe(true);
  expect(localResponse.elapsedMs).toBeLessThan(100);
  console.log(`authoring-local-response-ms=${localResponse.elapsedMs.toFixed(2)}`);
  await descriptorName.fill("Browser acceptance");
  await page.getByRole("button", { name: "Add exact condition" }).click();
  await page.getByLabel("Condition path 1").fill("acceptance");
  await chooseSelectOption(page, page.getByLabel("Expected type 1"), "Boolean");
  await chooseSelectOption(page, page.getByLabel("Expected value 1"), "true");
  await expect(page.getByText("acceptance = true", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("1 of 1 example matched", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Create descriptor" }).click();
  // Creation redirects on its own; there is no link left for the operator to
  // notice, and Back cannot resubmit the committed form.
  await expect(page.getByRole("link", { name: "Open created descriptor" })).toHaveCount(0);

  await expect(page.getByRole("heading", { name: "Browser acceptance" })).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Descriptor created and active." }).first(),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/descriptors\/[0-9a-f-]+$/);
  await page.getByLabel("Descriptor name").fill("Browser acceptance edited");
  // The timestamp policy is authored once here, on the descriptor. The metric
  // below deliberately leaves it alone and inherits it.
  await page.getByRole("button", { name: "Change time" }).click();
  await page
    .getByRole("group", { name: "Timestamp source" })
    .getByRole("button", { name: "Event field" })
    .click();
  await page.getByLabel("Timestamp event path").fill("payload.timestamp");
  await chooseSelectOption(page, page.getByLabel("Timestamp encoding"), "Epoch milliseconds");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Save descriptor" }).click();
  await expect(page.locator("footer").getByText("Descriptor saved.", { exact: true })).toBeVisible();
  const savedDescriptorUrl = page.url();
  await page.getByRole("link", { name: "Back to descriptors" }).click();

  const descriptorsTable = page.getByRole("table", { name: "Descriptors" });
  let descriptorRow = descriptorsTable.getByRole("row").filter({ hasText: "Browser acceptance edited" });
  await expect(descriptorRow).toBeVisible();
  await expect(descriptorRow.getByRole("img", { name: "Active descriptor" })).toBeVisible();
  await expect(descriptorRow).toContainText("1 match");

  await page.goto(savedDescriptorUrl);
  await page.getByRole("link", { name: "Create metric", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New metric" })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole("heading", { name: "Which events feed this metric?" })).toBeVisible();
  await expect(page.getByLabel("Replace descriptor 1")).toContainText("Browser acceptance edited");
  await attachMetricExample(page);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("option", { name: /payload\.amount/ }).click();
  await page.getByRole("button", { name: "Measure payload.amount" }).click();
  await page.getByRole("option", { name: /payload\.region/ }).click();
  await page.getByRole("button", { name: "Add payload.region as label" }).click();
  await expect(page.getByLabel("Label 1 name")).toHaveValue("region");
  await page.getByRole("button", { name: "Zen expression", exact: true }).click();
  const valueExpression = page.locator("#metric-value-expression");
  await valueExpression.fill("payload.amount +");
  await expect(page.getByText("Syntax needs attention", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Review metric" })).toBeDisabled();
  await valueExpression.fill("payload.amount");
  await valueExpression.press("Escape");
  await page.getByRole("button", { name: "Add event filter" }).click();
  await page.locator("#metric-filter-expression").fill("acceptance == true");
  await page.locator("#metric-filter-expression").press("Escape");
  await expect(page.locator("#metric-value-expression-status")).toContainText("Syntax valid");
  await expect(page.locator("#metric-filter-expression-status")).toContainText("Syntax valid");
  await expect(page.getByLabel("Extracted measurements")).toContainText("49.5");
  await page.getByRole("button", { name: "Review metric" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "Name and review your metric" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create and start collecting" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByLabel("Metric name").fill("Checkout latency");
  await page.getByLabel("Metric name").blur();
  await expect(page.getByRole("button", { name: "Create and start collecting" })).toBeDisabled();
  await page.getByLabel("Metric name").fill("browser_amount");
  await page.getByRole("button", { name: "Description · optional" }).click();
  await page.getByLabel("Metric description").fill("Browser-created numeric metric");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole("checkbox", { name: "Start collecting after creation" })).toBeChecked();
  await expect.poll(() => previewRequests).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Create and start collecting" }).click();

  const metricsPane = page.locator('section[aria-label="Metrics"]');
  let metricRow = metricsPane.getByRole("link").filter({ hasText: "browser_amount" });
  await expect(metricRow).toBeVisible();
  await expect(metricRow).toContainText("metric");
  await expect(metricRow).toContainText("Browser-created numeric metric");
  await expect(metricRow.getByRole("img", { name: "Online" })).toBeVisible();
  await expect(metricRow).toContainText("v1");

  // Continue the same source → definition → result story into a one-input
  // equation. Automatic alignment has no join question for one source.
  await metricsPane.getByRole("link", { name: "New equation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New equation", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Custom formula" }).click();
  await page.getByRole("button", { name: "Add input" }).first().click();
  const inputEditor = page.getByRole("dialog", { name: "Add input" });
  const metricVersion = inputEditor.getByLabel("Metric version");
  await metricVersion.click();
  await metricVersion.pressSequentially("browser_amount");
  await page.getByRole("option", { name: /^browser_amount v1\b/ }).click();
  await inputEditor.getByRole("button", { name: "Add input" }).click();
  await expect(page.getByText("Result labels follow the Base metric automatically.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await page.getByLabel("Formula", { exact: true }).fill("browser_amount * 1");
  await page.getByLabel("Formula", { exact: true }).press("Escape");
  await expect(page.locator("#derived-formula-parsed")).toHaveText("browser_amount × 1");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "Review and publish this equation" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish equation" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByLabel("Name", { exact: true }).fill("browser_amount_identity");
  await expect(page.getByRole("button", { name: "Publish equation" })).toBeEnabled();
  await page.getByRole("button", { name: "Publish equation" }).click();
  await expect(metricsPane.getByText("browser_amount_identity", { exact: true })).toBeVisible();
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());


  await page.getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.getByRole("button", { name: "Setup and visualization" }).click();
  await page.getByRole("button", { name: "Send event after activation" }).click();
  await expect(page.getByRole("button", { name: "Create an ingestion key" })).toHaveCount(0);
  await expect(page.getByLabel("Paste an ingestion key")).toHaveCount(0);
  await page.getByRole("button", { name: "Send event", exact: true }).click();
  const testEventReceipt = page.getByLabel("Test event receipt");
  await expect(testEventReceipt).toHaveAttribute("aria-busy", "false");
  await expect(testEventReceipt).toContainText("Test event accepted");
  await expect(testEventReceipt).toContainText("1 event accepted · 1 target row committed");
  await expect(testEventReceipt.getByText("Accepted", { exact: true })).toBeVisible();
  await expect(testEventReceipt).toContainText("1 committed");
  await expect(testEventReceipt.getByRole("link", { name: "Open equation" })).toBeVisible();
  await page.getByRole("button", { name: "Close" }).first().click();
  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await metricRow.click();
  await expect(page.getByText("Data received", { exact: true })).toBeVisible({ timeout: 30_000 });

  await page.getByRole("link", { name: "Ingestion keys" }).click();
  await expect(page.getByRole("heading", { name: "Ingestion keys" })).toBeVisible();
  await page.getByRole("button", { name: "Create key" }).click();
  const createKeyDialog = page.getByRole("dialog", { name: "Create ingestion key" });
  await createKeyDialog.getByLabel("Key name").fill("Browser producer");
  await createKeyDialog.getByRole("button", { name: "Create key" }).click();
  const keyReveal = page.getByRole("dialog", { name: "Save your ingestion key" });
  expect(await keyReveal.getByRole("textbox", { name: "Ingestion key" }).inputValue()).toMatch(/^byu_/);
  await keyReveal.getByRole("button", { name: "I've saved the key" }).click();

  const keyRow = page
    .getByRole("table", { name: "Ingestion API keys" })
    .getByRole("row")
    .filter({ hasText: "Browser producer" });
  await keyRow.getByRole("button", { name: "Revoke ingestion key Browser producer" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke key" }).click();
  await expect(keyRow).toContainText("Revoked");

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await metricRow.click();
  await expect(pageErrors).toEqual([]);
  await page.getByRole("link", { name: "Edit browser_amount" }).click();
  await expect(page.getByRole("heading", { name: "Edit browser_amount" })).toBeVisible();
  if (phase5) await attachRetainedMetricExample(page); else await attachMetricExample(page);
  await page.getByRole("button", { name: "Zen expression", exact: true }).click();
  await page.locator("#metric-value-expression").fill("payload.amount + 0");
  await page.locator("#metric-value-expression").press("Escape");
  await expect(page.locator("#metric-value-expression-status")).toContainText("Syntax valid");
  await expect(page.getByLabel("Extracted measurements")).toContainText("49.5");
  await page.getByRole("button", { name: "Review metric" }).click();
  await expect(page.getByText(/This changes metric identity/)).toBeVisible();
  await page.getByRole("button", { name: "Save and collect" }).click();
  await page.getByRole("dialog", { name: "Save this identity change as a new metric version?" })
    .getByRole("button", { name: "Save new version" })
    .click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await expect(metricRow).toBeVisible();
  await expect(page.locator('section[aria-label="Metrics"]').getByText("v2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Disable…" }).click();
  await page.getByRole("dialog", { name: /Disable metric/ })
    .getByRole("button", { name: "Disable metric" })
    .click();
  await expect(page.getByRole("button", { name: "Enable browser_amount" })).toBeVisible();

  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New metric" }).click();
  await expect(page.getByRole("heading", { name: "New metric" })).toBeVisible();

  await page.getByRole("link", { name: "Start with a descriptor" }).click();
  await page.getByLabel("Choose descriptor").click();
  await page.getByRole("option", { name: "Browser acceptance edited", exact: true }).click();
  await expect(page.getByLabel("Replace descriptor 1")).toContainText("Browser acceptance edited");
  if (phase5) await attachRetainedMetricExample(page); else await attachMetricExample(page);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Each array item", exact: true }).click();
  const rowSourceExpression = page.getByRole("combobox", { name: "Array field", exact: true });
  await choosePathOption(page, rowSourceExpression, "data");
  const arrayValuePath = page.getByRole("combobox", { name: "Value from each item", exact: true });
  await choosePathOption(page, arrayValuePath, "item.value");
  await page.getByRole("button", { name: "Label settings · names, paths and order" }).click();
  await page.getByRole("button", { name: "Add breakdown", exact: true }).click();
  const eventLabelPath = page.getByRole("combobox", { name: "Label 1 path", exact: true });
  await choosePathOption(page, eventLabelPath, "appName");
  await expect(page.getByLabel("Label 1 name")).toHaveValue("appName");
  await page.getByRole("button", { name: "Add breakdown", exact: true }).click();
  await page.getByRole("group", { name: "Label 2 source" }).getByRole("button", { name: "Each item" }).click();
  const itemLabelPath = page.getByRole("combobox", { name: "Label 2 path", exact: true });
  await choosePathOption(page, itemLabelPath, "region");
  await expect(page.getByLabel("Label 2 name")).toHaveValue("region");
  await expect(page.getByLabel("Extracted measurements")).toContainText("appName=foo");
  await expect(page.getByText("1 event → 2 items → 2 measurements", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review metric" }).click();
  await page.getByLabel("Metric name").fill("browser_array_amount");
  await page.getByRole("button", { name: "Description · optional" }).click();
  await page.getByLabel("Metric description").fill("Browser-created array numeric metric");
  await expect(page.getByLabel("Extracted measurements")).toContainText("region=");
  await page.getByRole("button", { name: "Create and start collecting" }).click();

  let arrayMetricRow = page.locator('section[aria-label="Metrics"]').getByRole("link").filter({ hasText: "browser_array_amount" });
  await expect(arrayMetricRow).toBeVisible();
  await expect(arrayMetricRow).toContainText("metric");
  await expect(arrayMetricRow).toContainText("Browser-created array numeric metric");
  await expect(arrayMetricRow.getByRole("img", { name: "Online" })).toBeVisible();
  await expect(arrayMetricRow).toContainText("v1");
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());

  await page.getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.getByRole("button", { name: "Setup and visualization" }).click();
  await page.getByRole("button", { name: "Open test-event sender" }).click();
  await page.getByRole("button", { name: "Send event", exact: true }).click();
  const arrayEventReceipt = page.getByLabel("Test event receipt");
  await expect(arrayEventReceipt).toHaveAttribute("aria-busy", "false");
  await expect(arrayEventReceipt).toContainText("Test event accepted");
  await expect(arrayEventReceipt).toContainText("1 event accepted · 2 target rows committed");
  await expect(arrayEventReceipt.getByText("Accepted", { exact: true })).toBeVisible();
  await expect(arrayEventReceipt).toContainText("2 committed");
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
  await expect(page.getByRole("link", { name: "Query", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Extract each item")).toContainText("data");
  await expect(page.getByLabel("Extract each item")).toContainText("item.value");
  await expect(page.getByRole("table", { name: "Label sources" })).toContainText("Itemregion");
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(page.getByLabel("Metric ingest statistics")).toContainText("Stored observations");

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  arrayMetricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_array_amount", { exact: true });
  await arrayMetricRow.click();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Disable…" }).click();
  await page.getByRole("dialog", { name: /Disable metric/ })
    .getByRole("button", { name: "Disable metric" })
    .click();
  await expect(page.getByRole("button", { name: "Enable browser_array_amount" })).toBeVisible();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("dialog", { name: /Delete metric/ })
    .getByRole("button", { name: "Delete metric" })
    .click();
  await expect(arrayMetricRow).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "browser_array_amount soft-deleted" })).toBeVisible();

  await page.getByRole("link", { name: "Descriptors" }).click();
  descriptorRow = page
    .getByRole("table", { name: "Descriptors" })
    .getByRole("row")
    .filter({ hasText: "Browser acceptance edited" });
  await descriptorRow.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Disable descriptor…" }).click();
  await page.getByRole("dialog", { name: /Disable descriptor/ })
    .getByRole("button", { name: "Disable descriptor" })
    .click();
  await expect(descriptorRow.getByRole("img", { name: "Disabled descriptor" })).toBeVisible();

  await page.getByRole("link", { name: /^Metrics\b/ }).click();
  metricRow = page.locator('section[aria-label="Metrics"]').getByText("browser_amount", { exact: true });
  await metricRow.click();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("dialog", { name: /Delete metric/ })
    .getByRole("button", { name: "Delete metric" })
    .click();
  await expect(metricRow).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "browser_amount soft-deleted" })).toBeVisible();

  // Both metrics are disabled and soft-deleted, so nothing would be unscheduled:
  // the descriptor deletes and its history is explicitly preserved.
  await page.getByRole("link", { name: "Descriptors" }).click();
  descriptorRow = page
    .getByRole("table", { name: "Descriptors" })
    .getByRole("row")
    .filter({ hasText: "Browser acceptance edited" });
  await descriptorRow.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete descriptor…" }).click();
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
  await namespaceRow.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete namespace…" }).click();
  const deleteNamespaceDialog = page.getByRole("dialog", { name: "Delete Browser acceptance namespace?" });
  // The modal hides the table from role queries while deletion is pending.
  // Wait for the mutation (including cold dev-route compilation on CI) before
  // treating an absent accessible row as evidence of deletion.
  const deleteResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/control/namespaces/${createdNamespace.id}`
      && response.request().method() === "DELETE", { timeout: 60_000 });
  await deleteNamespaceDialog
    .getByRole("button", { name: "Delete namespace", exact: true })
    .click();
  expect((await deleteResponse).status()).toBe(200);
  await expect(deleteNamespaceDialog).toBeHidden();
  await expect(namespaceRow).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Deleted namespace Browser acceptance namespace." })).toBeVisible();
});

test("specific scope searches retained values and automatically carries matching examples into measurement", async ({ page, context }, testInfo) => {
  page.setDefaultTimeout(15_000);
  const cookie = await fixture.login();
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", { name: "Scoped application events", selectors: [{ path: "appName" }, { path: "eventName" }], timestampSource: { kind: "wallClock" } });
  const key = await fixture.mutate<{ snapshotVersion: string; value: { apiKey: string } }>(cookie, "/api/control/ingestion-keys", { name: "Scoped example producer" });
  await fixture.waitForEngineSnapshot(key.snapshotVersion);
  const events = [
    { appName: "checkout", eventName: "payment.completed", duration_ms: 42.5 },
    { appName: "checkout", eventName: "cart.abandoned", duration_ms: 12 },
    { appName: "billing", eventName: "invoice.paid", duration_ms: 91 },
    { appName: "billing", eventName: "invoice.created", duration_ms: 100 },
  ];
  await fixture.ingest(key.value.apiKey, JSON.stringify(events));
  await fixture.waitForCatalogEntries("descriptor", descriptor.value.descriptorId, events.length);
  let discoveryRequests = 0;
  page.on("request", (request) => { if (request.url().endsWith("/sampling/discover") && request.postDataJSON()?.mode === "examples") discoveryRequests++; });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${fixture.controlOrigin}/metrics/new?descriptor=${descriptor.value.descriptorId}`);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await page.getByRole("button", { name: "Choose values for appName" }).click();
  await page.getByRole("checkbox", { name: 'appName "checkout"', exact: true }).check();
  await page.getByRole("button", { name: "Choose values for eventName" }).click();
  const values = page.getByLabel("Observed eventName values");
  await expect(values).toContainText("payment.completed");
  await expect(values).not.toContainText("invoice.paid");
  await page.getByRole("checkbox", { name: 'eventName "payment.completed"', exact: true }).check();
  await expect(page.getByLabel("Example results")).toContainText("payment.completed");
  await expect(page.getByText(/1 retained example across/)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("region", { name: "Which events feed this metric?" }).evaluate((element) => { element.scrollTop = 0; });
  await page.screenshot({ path: testInfo.outputPath("scope-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("region", { name: "Which events feed this metric?" }).evaluate((element) => { element.scrollTop = 0; });
  expect(await page.getByLabel("Event scope", { exact: true }).evaluate((element) => element.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await expect(page.getByRole("button", { name: "Continue" })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("scope-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const discoveriesBeforeMeasurement = discoveryRequests;
  await page.getByRole("button", { name: "Continue" }).click();
  await choosePathOption(page, page.getByRole("combobox", { name: "Value field", exact: true }), "duration_ms");
  await expect(page.getByLabel("Extracted measurements")).toContainText("42.5");
  expect(discoveryRequests).toBe(discoveriesBeforeMeasurement);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Use any value for eventName" }).click();
  await expect(page.getByLabel("Example results")).toContainText("cart.abandoned");
  await expect(page.getByLabel("Example results")).not.toContainText("invoice.paid");
  await page.getByRole("button", { name: "Choose values for appName" }).click();
  await page.getByRole("button", { name: 'Remove appName "checkout"' }).click();
  await expect(page.getByLabel("Example results").getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  expect(errors).toEqual([]);
});

test("Zen language assistance preserves edits and evaluates representative examples independently of scope", async ({ page, context }, testInfo) => {
  page.setDefaultTimeout(15_000);
  const cookie = await fixture.login();
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", { name: "Language examples", selectors: [{ path: "appName" }, { path: "eventName" }], timestampSource: { kind: "wallClock" } });
  // Match the trusted-LAN demo: randomUUID is unavailable outside secure contexts.
  await page.addInitScript(() => Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined }));
  await page.goto(`${fixture.controlOrigin}/metrics/new?descriptor=${descriptor.value.descriptorId}`);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await attachMetricExample(page, '[{"appName":"web","eventName":"checkout","duration_ms":36.6},{"appName":"web","eventName":"logout"},{"unrelated":true},{"appName":"web","eventName":"mixed","duration_ms":"slow"}]');
  await expect(page.getByLabel("Replace descriptor 1")).toContainText("Language examples");
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await page.getByRole("button", { name: "Use any value for appName" }).click();
  await page.getByRole("button", { name: "Use any value for eventName" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Zen expression", exact: true }).click();
  const editor = page.locator("#metric-value-expression");
  await editor.fill("duration_ms");
  await editor.press("Escape");
  await expect(page.getByLabel("Extracted measurements")).toContainText("36.6");
  await page.getByRole("button", { name: /mixed · 4/ }).click();
  await expect(page.getByLabel("Collected value type")).toContainText("Numeric");
  await page.getByRole("button", { name: /checkout · 1/ }).click();
  await editor.fill("duration_ms / 1000");
  await editor.press("Escape");
  await expect(page.getByLabel("Extracted measurements")).toContainText("0.0366");
  await expect(page.getByLabel("Example results")).toContainText("Outside event scope");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("region", { name: "What should each event produce?" }).evaluate((element) => { element.scrollTop = 0; });
  await page.screenshot({ path: testInfo.outputPath("measurement-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("region", { name: "What should each event produce?" }).evaluate((element) => { element.scrollTop = 0; });
  expect(await editor.evaluate((element) => element.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await expect(page.getByRole("button", { name: "Review metric" })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("measurement-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: /logout · 2/ }).click();
  const absentField = page.locator("#metric-value-expression-status")
    .getByText("Not observed: duration_ms", { exact: true });
  await expect(absentField).toBeVisible();
  await expect(absentField).toHaveAttribute("title", /Not observed in this example: duration_ms/);
  await expect(page.locator("#metric-value-expression-status")).toContainText("Syntax valid");
  await expect(page.getByRole("button", { name: "Review metric" })).toBeEnabled();
  await page.getByRole("button", { name: /checkout · 1/ }).click();
  await editor.fill("rou");
  await editor.press("Control+Space");
  await expect(page.getByRole("option", { name: /^round/ })).toBeVisible();
  // CodeMirror deliberately ignores completion keys for 75 ms after opening.
  // Wait through that interaction guard before simulating the next keystroke.
  await page.waitForTimeout(100);
  await editor.press("Enter");
  await expect(editor).toHaveText("round(num)");
  await editor.pressSequentially("duration_ms");
  await editor.press("Escape");
  await expect(editor).toHaveText("round(duration_ms)");
  await expect(page.getByLabel("Extracted measurements")).toContainText("37");
  await editor.fill('d("2026-09-05").ye');
  await editor.press("Control+Space");
  // Ctrl+Space can refresh an already visible automatic list. CodeMirror
  // keeps the old options mounted but ignores clicks until the refresh ends.
  await page.locator(".cm-tooltip-autocomplete:not(.cm-tooltip-autocomplete-disabled)")
    .getByRole("option", { name: /^year/ }).click();
  await expect(editor).toHaveText('d("2026-09-05").year()');
  await expect(page.getByLabel("Extracted measurements")).toContainText("2026");
  await editor.fill("duration_ms +\n10");
  await editor.press("Control+End");
  await editor.pressSequentially("0");
  await editor.press("Control+z");
  await expect(editor).toHaveText("duration_ms +10");
  await editor.fill("duraton_ms / 1000");
  await editor.press("Escape");
  await expect(page.locator(".cm-lintRange-warning")).toBeVisible();
  await page.getByRole("button", { name: "Language reference" }).click();
  await page.getByRole("button", { name: "Functions & methods" }).click();
  await page.getByRole("textbox", { name: "Search functions" }).fill("round");
  await page.getByRole("button", { name: /round.*Rounds a number/ }).click();
  await expect(page.getByText("Example: round(36.646, 2)", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
