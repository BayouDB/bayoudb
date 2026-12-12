import { expect, test } from "@playwright/test";
import { FullStackFixture } from "../full-stack-fixture";
let fixture: FullStackFixture;
let cookie: string;
let descriptorId: string;
test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  cookie = await fixture.login();
  for (const name of ["Checkout events", "Payments"]) {
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", { name, selectors: [{ path: "eventName" }, { path: "appName" }], timestampSource: { kind: "wallClock" } });
    if (name === "Checkout events") descriptorId = descriptor.value.descriptorId;
  }
  await fixture.clickhouse(`INSERT INTO event_key_samples SELECT 'default','descriptor',toUUID('${descriptorId}'),toUInt128(number+1),map('eventName',concat('"checkout.',leftPad(toString(number),3,'0'),'"'),'appName','"storefront"'),now64(3),generateUUIDv4(),concat('{"eventName":"checkout.',leftPad(toString(number),3,'0'),'","appName":"storefront","amount":42.5,"region":"us-east","customer":{"tier":"premium"}}'),now64(3)+INTERVAL 7 DAY FROM numbers(125)`, fixture.clickhouseDatabase);
});
test.afterAll(async () => { await fixture?.stop(); });
test("catalog searches beyond page one, opens focused details, and fits desktop and mobile", async ({ page, context }, testInfo) => {
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${fixture.controlOrigin}/catalog`);
  await expect(page.getByRole("combobox", { name: "Filter by descriptor" })).toHaveValue("All descriptors");
  const rows = page.getByRole("table", { name: "Events", exact: true }).getByRole("row");
  await expect(rows).toHaveCount(51);
  await expect(page.getByLabel("Retained event payload")).toHaveCount(0);
  const nextBounds = await page.getByRole("button", { name: "Next", exact: true }).boundingBox();
  expect(nextBounds!.y + nextBounds!.height).toBeLessThan(1000);
  await page.screenshot({ path: testInfo.outputPath("catalog-desktop.png"), fullPage: true });
  console.info("Catalog screenshots:", testInfo.outputPath("catalog-desktop.png"), testInfo.outputPath("catalog-inspector.png"), testInfo.outputPath("catalog-mobile.png"));
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(rows.nth(1)).toContainText("checkout.050");
  const search = page.getByRole("textbox", { name: "Search events" });
  await search.fill("checkout.124");
  await expect(rows).toHaveCount(2);
  await rows.nth(1).focus(); await rows.nth(1).press("Enter");
  await page.getByRole("tab", { name: "Payload", exact: true }).click();
  await expect(page.getByLabel("Retained event payload")).toContainText('"amount"');
  await expect(page.getByText("Sample identity", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("catalog-inspector.png"), fullPage: true });
  await page.getByRole("tab", { name: "Identity & retention" }).click();
  await expect(page.getByText("Sample identity", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Payload", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel("Retained event payload")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("catalog-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "Close event details" }).click();
  await search.fill("missing-event");
  await expect(page.getByText("No events match your search")).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(rows).toHaveCount(51);
  const descriptor = page.getByRole("combobox", { name: "Filter by descriptor" });
  await descriptor.fill("Pay");
  await page.getByRole("option", { name: "Payments", exact: true }).click();
  await expect(page.getByText("No retained events", { exact: true })).toBeVisible();
  await page.goto(`${fixture.controlOrigin}/catalog?scope=descriptor&descriptor=${descriptorId}&key=125`);
  await page.getByRole("tab", { name: "Payload", exact: true }).click();
  await expect(page.getByLabel("Retained event payload")).toContainText("checkout.124");
  await page.getByRole("link", { name: "Open full editor", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Replace descriptor 1" })).toContainText("Checkout events");
  await expect(page.getByRole("button", { name: "Choose values for eventName", exact: true })).toContainText('"checkout.124"');
  await expect(page.getByRole("button", { name: "Choose values for appName", exact: true })).toContainText('"storefront"');
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  await expect(page.getByLabel("Selected test event", { exact: true })).toContainText("checkout.124");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByLabel("Value field", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("catalog-create-metric.png"), fullPage: true });

  await page.goto(`${fixture.controlOrigin}/metrics/new?descriptor=${descriptorId}&key=9999`);
  await expect(page.getByText(/Could not preselect the catalog event/)).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Replace descriptor 1" })).toContainText("Checkout events");
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
});

test("one retained event becomes a tested metric without rebuilding the scope", async ({ page, context }) => {
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await page.goto(`${fixture.controlOrigin}/metrics/new`);
  await page.getByRole("textbox", { name: "Search events" }).fill("checkout.124");
  await page.getByRole("row").filter({ hasText: "checkout.124" }).click();
  await page.getByLabel("Search fields").fill("amount");
  await click("Measure amount");
  await expect(page.getByLabel("Metric name")).toHaveValue("checkout_124_amount");
  await expect(page.getByText("42.5", { exact: true }).first()).toBeVisible();
  await click("region");
  await expect(page.getByText("region = us-east", { exact: true })).toBeVisible();
  await click("Back to events");
  await expect(page.getByLabel("Search events")).toHaveValue("checkout.124");
  await click("Count events");
  await expect(page.getByLabel("Metric name")).toHaveValue("checkout_124_count");
  await click("Open full editor");
  await expect(page.getByRole("button", { name: "Count events", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${fixture.controlOrigin}/catalog?scope=descriptor&descriptor=${descriptorId}&key=125`);
  await click("Measure amount");
  await click("region");
  const request = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/control/definitions"));
  await click("Create and start collecting");
  const draft = (await request).postDataJSON();
  expect(draft).toMatchObject({ name: "checkout_124_amount", valueExpression: "amount", valueType: "numeric", enabled: true,
    labels: [{ name: "region", source: "event", path: "region" }] });
  expect(draft.descriptors[0].keyBinding).toEqual(expect.arrayContaining([
    { path: "eventName", values: [{ type: "string", value: "checkout.124" }] },
    { path: "appName", values: [{ type: "string", value: "storefront" }] },
  ]));
  await expect(page.getByRole("heading", { name: "checkout_124_amount", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Use in equation" }).click();
  await expect(page.getByRole("combobox", { name: "Part metric" })).toHaveValue("checkout_124_amount");
});

test("a wide event stays searchable beyond the expression completion window", async ({ page, context }, testInfo) => {
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  const payload = JSON.stringify({
    eventName: "checkout.wide", appName: "storefront",
    attributes: Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`value_${i}`, i])),
    shop: { region: "west", amount: 42.5, channel: "mobile" },
  });
  await fixture.clickhouse(`INSERT INTO event_key_samples SELECT 'default','descriptor',toUUID('${descriptorId}'),toUInt128(126),map('eventName','"checkout.wide"','appName','"storefront"'),now64(3),generateUUIDv4(),'${payload}',now64(3)+INTERVAL 7 DAY`, fixture.clickhouseDatabase);
  await page.goto(`${fixture.controlOrigin}/catalog?scope=descriptor&descriptor=${descriptorId}&key=126`);
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const search = page.getByLabel("Search fields");
  await expect(search).toBeVisible();
  await expect(page.getByRole("button", { name: /^Measure / })).toHaveCount(23);
  await click("Next fields");
  await expect(page.getByText("attributes.value_21", { exact: true })).toBeVisible();
  await search.fill("shop.amount");
  await click("Measure shop.amount");
  await expect(page.getByText("42.5", { exact: true })).toBeVisible();
  await click("Add grouping fields");
  const dialog = page.getByRole("dialog");
  const query = dialog.getByLabel("Find grouping fields");
  await query.fill("region");
  await click("shop.region");
  await query.fill("");
  await page.screenshot({ path: testInfo.outputPath("wide-grouping.png") });
  await query.fill("mobile");
  await expect(dialog.getByRole("button", { name: "Remove shop.region" })).toBeVisible();
  await click("shop.channel");
  await click("Done");
  await expect(page.getByText("region = west", { exact: true })).toBeVisible();
  await expect(page.getByText("channel = mobile", { exact: true })).toBeVisible();
  await click("Remove shop.region");
  await expect(page.getByText("region = west", { exact: true })).toHaveCount(0);
  await click("shop.amount");
  await dialog.getByLabel("Find measurement field").fill("value_4999");
  await click("attributes.value_4999");
  await expect(page.getByText("4999", { exact: true })).toBeVisible();
  expect(await page.locator("main *").count()).toBeLessThan(500);
  await page.setViewportSize({ width: 390, height: 844 });
  await click("Add grouping fields");
  await expect(dialog.getByRole("button", { name: "Remove shop.channel" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
