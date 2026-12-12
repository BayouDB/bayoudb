import { expect, test } from "@playwright/test";
import { FullStackFixture } from "../full-stack-fixture";

test("a first-time author can explore matching, collect a checkout and navigate by keyboard", async ({ page, context }) => {
  const fixture = await FullStackFixture.start();
  try {
    const cookie = await fixture.login();
    const split = cookie.indexOf("=");
    await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/control/test-event")) writes.push(request.url());
    });
    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    // A fresh workspace can test a calculation before creating any matching rules.
    await page.goto(`${fixture.controlOrigin}/metrics/new`);
    await page.getByRole("link", { name: "Write Zen expression" }).click();
    await click("Try checkout example");
    await expect(page.getByLabel("Returned value")).toContainText("4250");
    await click("Set up matching rules");
    await expect(page.getByRole("link", { name: "New descriptor" })).toHaveAttribute("target", "_blank");
    await click("Refresh descriptors");
    await click("Write Zen expression");
    await expect(page.locator("#metric-value-expression")).toHaveText("amount * 100");
    await page.goto(fixture.controlOrigin);
    await expect(page.getByRole("heading", { name: "Your first metric" })).toBeVisible();
    await click("Started");
    await expect(page.getByText("No match.", { exact: true })).toBeVisible();
    await click("Completed");
    await expect(page.getByText("Matched.", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Start with an example" }).click();
    await expect(page.getByLabel("Descriptor name")).toHaveValue("Completed checkouts");
    await click("Continue");
    await expect(page.getByText("1 of 1 example matched")).toBeVisible();
    await click("Create descriptor");
    await expect(page.getByRole("link", { name: "Create metric", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await page.getByRole("link", { name: "Create your first metric" }).click();
    await expect(page.getByRole("heading", { name: "Which events feed this metric?" })).toBeVisible();
    await click("Continue");
    await expect(page.getByLabel("Extracted measurements")).toContainText("42.5");
    await click("Review metric");
    await expect(page.getByLabel("Metric name")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Create and start collecting" })).toBeDisabled();
    await page.getByLabel("Metric name").fill("checkout_amount");
    await click("Create and start collecting");
    await click("Send test event");
    await expect(page.getByLabel("Test event JSON")).toHaveValue(/"amount": 42.5/);
    expect(writes).toHaveLength(0);
    await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());
    await click("Send event");
    await expect(page.getByLabel("Test event receipt")).toContainText("1 target row committed");
    expect(writes).toHaveLength(1);
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await fixture.metricRecord("checkout_amount")).rows[0]?.value).toBe(42.5);
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Find a page or action" }).fill("overview");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Your first metric" })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await click("Jump to a page");
    await page.getByRole("combobox", { name: "Find a page or action" }).fill("New metric");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "New metric", exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await fixture.stop();
  }
});
