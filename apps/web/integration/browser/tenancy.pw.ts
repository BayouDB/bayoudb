import { chooseSelectOption } from "./select-helper";
import { expect, test } from "@playwright/test";
import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

test("organization switching clears catalogs and one-time query credentials", async ({
  page,
}, testInfo) => {
  const fixture = await FullStackFixture.start({ configureStorage: false });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const cookie = await fixture.login();
    await fixture.mutate(cookie, "/api/control/organizations", {
      name: "Second organization",
    });
    await fixture.mutate(cookie, "/api/control/descriptors", {
      name: "Default-only events",
      selectors: [{ path: "eventName" }],
      timestampSource: { kind: "wallClock" },
    });
    await page.goto(`${fixture.controlOrigin}/login`);
    await page
      .getByLabel("Email or administrator username")
      .fill(PHASE4_ADMIN.username);
    await page
      .getByLabel("Password", { exact: true })
      .fill(PHASE4_ADMIN.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByLabel("Organization", { exact: true }),
    ).toContainText("Default");
    await page.goto(`${fixture.controlOrigin}/keys`);
    await page.getByLabel("Query key name").fill("Default dashboard");
    await page.getByRole("button", { name: "Create query key" }).click();
    await expect(
      page.getByText("Copy this key now. It is shown only once."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Create organization", exact: true }),
    ).toHaveCount(0);
    await chooseSelectOption(
      page,
      page.getByLabel("Organization", { exact: true }),
      "Second organization",
    );
    await expect(
      page.getByLabel("Organization", { exact: true }),
    ).toContainText("Second organization");
    await page.goto(`${fixture.controlOrigin}/keys`);
    await expect(
      page.getByText("Default dashboard", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Copy this key now. It is shown only once."),
    ).toHaveCount(0);
    await page.goto(`${fixture.controlOrigin}/descriptors`);
    await expect(
      page.getByText("Default-only events", { exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("second-organization.png"),
      fullPage: true,
    });
    await chooseSelectOption(
      page,
      page.getByLabel("Organization", { exact: true }),
      "Default",
    );
    await expect(
      page.getByLabel("Organization", { exact: true }),
    ).toContainText("Default");
    await page.goto(`${fixture.controlOrigin}/descriptors`);
    await expect(
      page.getByText("Default-only events", { exact: true }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await fixture.stop();
  }
});
