import { expect, test } from "@playwright/test";

import {
  FullStackFixture,
  PHASE4_ADMIN,
  PHASE4_EVENT_JSON,
} from "../full-stack-fixture";

let fixture: FullStackFixture;
const acceptancePhase = process.env.BAYOU_ACCEPTANCE_PHASE;
const phase5 = acceptancePhase === "5";
test.skip(acceptancePhase !== "4" && acceptancePhase !== "5", "Authoring journey is covered by Phase 4 and 5 modes");

test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
});

test.afterAll(async () => {
  await fixture?.stop();
});

test("an administrator authors a metric and visibly observes collection", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Shape the stream." })).toBeVisible();

  const descriptorSection = page.locator("section.workspace").filter({
    has: page.getByRole("heading", { name: "Descriptors" }),
  });
  await descriptorSection.getByLabel("Name", { exact: true }).fill("Browser acceptance");
  await descriptorSection.getByLabel("Event path").fill("acceptance");
  await descriptorSection.getByLabel("Type").selectOption("boolean");
  await descriptorSection.getByLabel("Expected boolean").selectOption("true");
  await descriptorSection.getByRole("button", { name: "Create descriptor" }).click();

  let descriptorCard = descriptorSection.locator("article.card").filter({ hasText: "Browser acceptance" });
  await expect(descriptorCard).toBeVisible();
  await descriptorCard.getByRole("button", { name: "Edit" }).click();
  await descriptorSection.getByLabel("Name", { exact: true }).fill("Browser acceptance edited");
  await descriptorSection.getByRole("button", { name: "Save changes" }).click();
  descriptorCard = descriptorSection.locator("article.card").filter({ hasText: "Browser acceptance edited" });
  await expect(descriptorCard).toBeVisible();
  if (phase5) {
    await descriptorCard.getByLabel("Retain future matching events").check();
    await descriptorCard.getByLabel("Retention (hours)").fill("48");
    await descriptorCard.getByRole("button", { name: "Save sampling" }).click();
    await expect(descriptorCard.getByText("On", { exact: true })).toBeVisible();
  }

  const definitionSection = page.locator("section.workspace").filter({
    has: page.getByRole("heading", { name: "Metric definitions" }),
  });
  await definitionSection.getByLabel("Name", { exact: true }).fill("Browser amount");
  await definitionSection.getByLabel("Browser acceptance edited").check();
  await definitionSection.getByLabel("Enable immediately").check();

  const valueExpression = definitionSection.getByLabel("Value expression");
  await valueExpression.fill("payload.");
  await expect(valueExpression).toHaveAttribute("aria-invalid", "true");
  await expect(definitionSection.locator(".zen-diagnostic")).toContainText("characters");

  await valueExpression.fill("payload.amount");
  await definitionSection.getByLabel("Filter expression").fill("acceptance == true");
  await definitionSection.getByRole("button", { name: "Add label" }).click();
  await definitionSection.getByLabel("Label 1 output name").fill("region");
  await definitionSection.getByLabel("Label 1 event path").fill("payload.region");
  await definitionSection.getByRole("button", { name: "Event field" }).click();
  await definitionSection.getByLabel("Event path", { exact: true }).fill("payload.timestamp");
  await definitionSection.getByLabel("Encoding").selectOption("epochMillis");
  await definitionSection.getByRole("button", { name: "Paste fallback" }).click();
  await definitionSection.getByLabel("JSON event").fill(PHASE4_EVENT_JSON);
  await expect(definitionSection.getByText("Zen: valid", { exact: true })).toBeVisible();
  await definitionSection.getByRole("button", { name: "Run extraction preview" }).click();

  const preview = definitionSection.locator(".preview-result");
  await expect(preview).toContainText("Filter: passed");
  await expect(preview).toContainText("Value: 49.5 (numeric)");
  await expect(preview).toContainText("Labels: region=us");
  await expect(preview).toContainText("Timestamp: 1800000000 via field");
  await expect(preview).toContainText("Bucket: 1800000000 (30s)");

  await definitionSection.getByRole("button", { name: "Create definition" }).click();
  let definitionCard = definitionSection.locator("article.card").filter({ hasText: "Browser amount" });
  await expect(definitionCard).toContainText("Awaiting data");

  const keySection = page.locator("section.workspace").filter({
    has: page.getByRole("heading", { name: "Ingestion API keys" }),
  });
  await keySection.getByLabel("Name", { exact: true }).fill("Browser producer");
  await keySection.getByRole("button", { name: "Generate key" }).click();
  const secretPanel = keySection.getByRole("alert");
  await expect(secretPanel).toContainText("Copy this key now");
  const apiKey = (await secretPanel.locator("code").textContent())?.trim();
  expect(apiKey).toMatch(/^byu_/);

  await fixture.ingestWhenReady(apiKey!);
  await expect(definitionCard.getByText("Data received", { exact: true })).toBeVisible({ timeout: 30_000 });

  await definitionCard.getByRole("button", { name: "Edit" }).click();
  if (phase5) {
    await definitionSection.getByRole("button", { name: "Retained real sample" }).click();
    const samplePicker = definitionSection.getByLabel("Retained sample");
    await expect.poll(async () => {
      await definitionSection.getByRole("button", { name: "Refresh samples" }).click();
      await expect(definitionSection.getByText("Loading samples…")).not.toBeVisible();
      return samplePicker.locator("option").count();
    }, { timeout: 30_000 }).toBeGreaterThan(1);
    await samplePicker.selectOption({ index: 1 });
    await definitionSection.getByRole("button", { name: "Run extraction preview" }).click();
    await expect(definitionSection.locator(".preview-result")).toContainText("Value: 49.5 (numeric)");
    await expect(definitionSection.locator(".preview-result")).toContainText("Labels: region=us");
  }

  const samplingSection = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Unmatched events" }) });
  await expect(samplingSection).toContainText("The true rate counts every accepted unmatched event");
  await expect(samplingSection).toContainText("Retained rows, not event rate");

  const keyRow = keySection.getByRole("row").filter({ hasText: "Browser producer" });
  page.once("dialog", (dialog) => dialog.accept());
  await keyRow.getByRole("button", { name: "Revoke…" }).click();
  await expect(keyRow).toContainText("Revoked");

  await valueExpression.fill("payload.amount + 0");
  await expect(definitionSection.getByText("Zen: valid", { exact: true })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await definitionSection.getByRole("button", { name: "Save definition" }).click();
  await expect(definitionSection.getByRole("status").filter({ hasText: "Saved as metric version v2" })).toBeVisible();

  definitionCard = definitionSection.locator("article.card").filter({ hasText: "Browser amount" });
  await definitionCard.getByRole("button", { name: "Disable" }).click();
  await expect(definitionCard.getByText("disabled", { exact: true })).toBeVisible();

  descriptorCard = descriptorSection.locator("article.card").filter({ hasText: "Browser acceptance edited" });
  page.once("dialog", (dialog) => dialog.accept());
  await descriptorCard.getByRole("button", { name: "Disable" }).click();
  await expect(descriptorCard.getByText("Disabled", { exact: true })).toBeVisible();

  page.once("dialog", (dialog) => dialog.accept());
  await definitionCard.getByRole("button", { name: "Soft-delete…" }).click();
  await expect(definitionCard).toHaveCount(0);
});
