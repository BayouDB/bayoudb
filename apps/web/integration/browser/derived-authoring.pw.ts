import { expect, test } from "@playwright/test";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";
import { chooseSelectOption } from "./select-helper";

let fixture: FullStackFixture;

const mode = process.env.BAYOU_ACCEPTANCE_PHASE === "derived-authoring";
test.skip(!mode, "Derived authoring acceptance runs only in BAYOU_ACCEPTANCE_PHASE=derived-authoring mode");

/**
 * The derived-metric authoring journey: two numeric sources exist, and an
 * operator publishes an error share over them without typing SQL, a formula
 * string, or any identifier.
 */
test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  const cookie = await fixture.login();
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Derived acceptance events",
    selectors: [{ path: "derivedAcceptance", expected: { type: "boolean", value: true } }],
    timestampSource: { kind: "wallClock" },
  });

  for (const name of ["Acceptance errors", "Acceptance successes"]) {
    const definition = await fixture.mutate<{ value: { metricId: string } }>(cookie, "/api/control/definitions", {
      name,
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "amount",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      labels: [{ name: "region", path: "region" }],
      timestampSource: { kind: "wallClock" as const },
    });
    const base = name === "Acceptance errors" ? 2 : 8;
    await fixture.clickhouse(`INSERT INTO metrics_ingest
      (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('${definition.value.metricId}', '2027-02-10 09:00:00', '2027-02-10 09:00:05', 30, ${base * 100 + 1}, map('region','us'), ${base}),
      ('${definition.value.metricId}', '2027-02-10 09:00:30', '2027-02-10 09:00:35', 30, ${base * 100 + 2}, map('region','eu'), ${base * 2})`,
    fixture.clickhouseDatabase);
  }
});

test.afterAll(async () => { await fixture?.stop(); });

test("an administrator publishes an error share without writing SQL or an identifier", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("link", { name: "Derived metrics" }).click();
  await expect(page.getByRole("heading", { name: "Derived metrics", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "New derived metric" }).first().click();
  await expect(page.getByRole("heading", { name: "New derived metric", level: 1 })).toBeVisible();

  // Step 1 — inputs. Both pins are chosen from the catalog; the driver is named.
  await chooseSelectOption(page, page.getByLabel("Metric", { exact: true }), "Acceptance errors");
  await page.getByRole("button", { name: "Add input" }).click();
  await chooseSelectOption(page, page.getByLabel("Metric", { exact: true }), "Acceptance successes");
  await page.getByRole("button", { name: "Add input" }).click();

  await expect(page.getByLabel("Input 1 name")).toHaveValue("acceptance_errors");
  await expect(page.getByLabel("Input 2 name")).toHaveValue("acceptance_successes");
  await page.getByRole("checkbox", { name: /^Confirm the acceptance_errors aggregate/ }).click();
  await page.getByRole("checkbox", { name: /^Confirm the acceptance_successes aggregate/ }).click();
  await page.getByRole("group", { name: "acceptance_errors missing value policy" }).getByRole("button", { name: "Treat as zero" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 2 — align. Every dimension and every alignment is confirmed by hand.
  await page.getByRole("button", { name: "Add dimension region" }).click();
  await page.getByRole("checkbox", { name: /^Confirm dimension region/ }).click();
  await expect(page.getByRole("button", { name: "Use one value for every region" })).toBeVisible();
  await page.getByRole("button", { name: "Match acceptance_successes region to region" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 3 — calculate. The formula is a template over named operands.
  await chooseSelectOption(page, page.getByLabel("Template"), "Error share — 100 × errors ÷ (errors + successes)");
  await chooseSelectOption(page, page.getByLabel("Errors"), "acceptance_errors");
  await chooseSelectOption(page, page.getByLabel("Successes"), "acceptance_successes");
  await page.getByRole("button", { name: "Apply Error share" }).click();
  await expect(page.getByText("100 × acceptance_errors ÷ (acceptance_errors + acceptance_successes)")).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 4 — review and publish.
  await page.getByLabel("Name").fill("Acceptance error share");
  await page.getByLabel("Output unit").fill("percent");
  const pinned = page.getByRole("table", { name: "Pinned source versions" });
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_errors (driver)" })).toContainText("Acceptance errors v1");
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_errors (driver)" })).toContainText("treated as zero");
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_successes" })).toContainText("matched on region");
  await expect(page.getByText("30 seconds")).toBeVisible();
  // Nothing in the journey exposed the compiled statement.
  await expect(page.getByText("SELECT", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Publish derived metric" }).click();

  const row = page.getByRole("table", { name: "Derived metrics" }).getByRole("row").filter({ hasText: "Acceptance error share" });
  await expect(row).toContainText("current");
  await expect(row).toContainText("v1");
  await expect(row).toContainText("100 × acceptance_errors ÷ (acceptance_errors + acceptance_successes)");
  await expect(row).toContainText("30 seconds");
});
